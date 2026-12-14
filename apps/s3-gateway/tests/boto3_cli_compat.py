import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

for _proxy_var in (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
):
    os.environ.pop(_proxy_var, None)

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError


def http_request(
    url: str,
    method: str = "GET",
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with opener.open(req, timeout=15) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()


def run_aws_cli(endpoint: str, env_overrides: dict[str, str], args: list[str]) -> str:
    env = {**os.environ, **env_overrides}
    cmd = [sys.executable, "-m", "awscli", "--endpoint-url", endpoint, *args]
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=30)
    if proc.returncode != 0:
        raise AssertionError(
            f"awscli failed ({proc.returncode}) for {' '.join(args)}:\nSTDOUT: {proc.stdout}\nSTDERR: {proc.stderr}"
        )
    return proc.stdout.strip()


def main() -> None:
    endpoint = os.environ["BUCKIT_ENDPOINT"]
    bucket = os.environ["BUCKIT_BUCKET"]
    admin_ak = os.environ["BUCKIT_ACCESS_KEY_ID"]
    admin_sk = os.environ["BUCKIT_SECRET_ACCESS_KEY"]
    ro_ak = os.environ["BUCKIT_RO_ACCESS_KEY_ID"]
    ro_sk = os.environ["BUCKIT_RO_SECRET_ACCESS_KEY"]
    b_ak = os.environ.get("BUCKIT_TENANT_B_ACCESS_KEY_ID")
    b_sk = os.environ.get("BUCKIT_TENANT_B_SECRET_ACCESS_KEY")

    s3_cfg = Config(
        signature_version="s3v4",
        s3={"addressing_style": "path"},
    )
    admin = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=admin_ak,
        aws_secret_access_key=admin_sk,
        region_name="us-east-1",
        config=s3_cfg,
    )
    readonly = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=ro_ak,
        aws_secret_access_key=ro_sk,
        region_name="us-east-1",
        config=s3_cfg,
    )

    # 1. Boto3 Presigned PUT & GET
    put_url = admin.generate_presigned_url(
        "put_object",
        Params={"Bucket": bucket, "Key": "py/hello.txt", "ContentType": "text/plain"},
        ExpiresIn=300,
    )
    status, _, resp_body = http_request(
        put_url, method="PUT", body=b"hello-from-boto3", headers={"Content-Type": "text/plain"}
    )
    assert status == 200, f"Presigned PUT failed with {status}: {resp_body!r} (url={put_url})"

    get_url = admin.generate_presigned_url(
        "get_object",
        Params={"Bucket": bucket, "Key": "py/hello.txt"},
        ExpiresIn=300,
    )
    status, _, body = http_request(get_url, method="GET")
    assert status == 200 and body == b"hello-from-boto3", f"Presigned GET mismatch: {status} {body}"

    # Presigned tampering -> 403
    tampered_status, _, tampered_body = http_request(
        get_url.replace("hello.txt", "evil.txt"), method="GET"
    )
    assert tampered_status == 403 and b"SignatureDoesNotMatch" in tampered_body

    # Readonly presigned PUT rejected (403), GET allowed (200)
    ro_put_url = readonly.generate_presigned_url(
        "put_object",
        Params={"Bucket": bucket, "Key": "py/ro-denied.txt"},
        ExpiresIn=300,
    )
    ro_put_status, _, _ = http_request(ro_put_url, method="PUT", body=b"denied")
    assert ro_put_status == 403, f"Expected 403 for readonly PUT, got {ro_put_status}"

    ro_get_url = readonly.generate_presigned_url(
        "get_object",
        Params={"Bucket": bucket, "Key": "py/hello.txt"},
        ExpiresIn=300,
    )
    ro_get_status, _, ro_get_body = http_request(ro_get_url, method="GET")
    assert ro_get_status == 200 and ro_get_body == b"hello-from-boto3"

    # 2. Boto3 CORS + OPTIONS preflight
    admin.put_bucket_cors(
        Bucket=bucket,
        CORSConfiguration={
            "CORSRules": [
                {
                    "ID": "boto-cors",
                    "AllowedOrigins": ["https://studio.example.com"],
                    "AllowedMethods": ["GET", "PUT", "HEAD"],
                    "AllowedHeaders": ["*"],
                    "ExposeHeaders": ["ETag"],
                    "MaxAgeSeconds": 900,
                }
            ]
        },
    )
    cors = admin.get_bucket_cors(Bucket=bucket)
    assert cors["CORSRules"][0]["AllowedOrigins"] == ["https://studio.example.com"]

    opt_status, opt_headers, _ = http_request(
        f"{endpoint}/{bucket}/py/hello.txt",
        method="OPTIONS",
        headers={
            "Origin": "https://studio.example.com",
            "Access-Control-Request-Method": "GET",
        },
    )
    assert opt_status == 200
    assert opt_headers.get("access-control-allow-origin") == "https://studio.example.com"

    # 3. Boto3 Bucket Policy enforcement
    admin.put_bucket_policy(
        Bucket=bucket,
        Policy=json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Sid": "DenyDeletePy",
                        "Effect": "Deny",
                        "Principal": "*",
                        "Action": "s3:DeleteObject",
                        "Resource": f"arn:aws:s3:::{bucket}/py/*",
                    }
                ],
            }
        ),
    )
    fetched_pol = json.loads(admin.get_bucket_policy(Bucket=bucket)["Policy"])
    assert fetched_pol["Statement"][0]["Sid"] == "DenyDeletePy"

    try:
        admin.delete_object(Bucket=bucket, Key="py/hello.txt")
        raise AssertionError("Expected DeleteObject to be denied by bucket policy")
    except ClientError as exc:
        assert exc.response["ResponseMetadata"]["HTTPStatusCode"] == 403

    admin.delete_bucket_policy(Bucket=bucket)

    # 4. Boto3 Versioning + Tagging + ListObjectVersions + DeleteMarker
    admin.put_bucket_versioning(Bucket=bucket, VersioningConfiguration={"Status": "Enabled"})
    assert admin.get_bucket_versioning(Bucket=bucket)["Status"] == "Enabled"

    v1 = admin.put_object(Bucket=bucket, Key="py/versioned.txt", Body=b"v1-data", Tagging="env=dev")["VersionId"]
    v2 = admin.put_object(Bucket=bucket, Key="py/versioned.txt", Body=b"v2-data")["VersionId"]
    assert v1 != v2

    tags_v1 = admin.get_object_tagging(Bucket=bucket, Key="py/versioned.txt", VersionId=v1)["TagSet"]
    assert tags_v1 == [{"Key": "env", "Value": "dev"}]

    admin.put_object_tagging(
        Bucket=bucket,
        Key="py/versioned.txt",
        Tagging={"TagSet": [{"Key": "tier", "Value": "gold"}]},
    )
    assert admin.get_object_tagging(Bucket=bucket, Key="py/versioned.txt")["TagSet"] == [
        {"Key": "tier", "Value": "gold"}
    ]

    listed = admin.list_object_versions(Bucket=bucket, Prefix="py/versioned.txt")
    assert len(listed.get("Versions", [])) == 2, f"Unexpected listed={listed!r}"

    del_res = admin.delete_object(Bucket=bucket, Key="py/versioned.txt")
    assert del_res.get("DeleteMarker") is True
    dm_ver = del_res["VersionId"]
    admin.delete_object(Bucket=bucket, Key="py/versioned.txt", VersionId=dm_ver)
    restored = admin.get_object(Bucket=bucket, Key="py/versioned.txt")["Body"].read()
    assert restored == b"v2-data"

    # 5. Boto3 Lifecycle + Unsupported 501 check
    admin.put_bucket_lifecycle_configuration(
        Bucket=bucket,
        LifecycleConfiguration={
            "Rules": [
                {
                    "ID": "expire-logs",
                    "Status": "Enabled",
                    "Filter": {"Prefix": "logs/"},
                    "Expiration": {"Days": 14},
                }
            ]
        },
    )
    lc = admin.get_bucket_lifecycle_configuration(Bucket=bucket)
    assert lc["Rules"][0]["ID"] == "expire-logs"
    assert lc["Rules"][0]["Expiration"]["Days"] == 14

    try:
        admin.get_object_acl(Bucket=bucket, Key="py/versioned.txt")
        raise AssertionError("Expected 501 NotImplemented for GetObjectAcl")
    except ClientError as exc:
        assert exc.response["ResponseMetadata"]["HTTPStatusCode"] == 501

    # 6. AWS CLI verification (`python -m awscli`)
    with tempfile.TemporaryDirectory() as tmpdir:
        aws_cfg = Path(tmpdir) / "aws_config"
        aws_cfg.write_text(
            "[default]\ns3 =\n    signature_version = s3v4\n    addressing_style = path\n",
            encoding="utf-8",
        )
        cli_env = {
            "AWS_ACCESS_KEY_ID": admin_ak,
            "AWS_SECRET_ACCESS_KEY": admin_sk,
            "AWS_DEFAULT_REGION": "us-east-1",
            "AWS_CONFIG_FILE": str(aws_cfg),
        }

        ls_out = run_aws_cli(endpoint, cli_env, ["s3", "ls"])
        assert bucket in ls_out, f"Bucket missing from aws s3 ls: {ls_out}"

        src_path = Path(tmpdir) / "cli-upload.txt"
        dst_path = Path(tmpdir) / "cli-download.txt"
        src_path.write_text("hello-from-awscli", encoding="utf-8")

        run_aws_cli(endpoint, cli_env, ["s3", "cp", str(src_path), f"s3://{bucket}/cli/file.txt"])
        run_aws_cli(endpoint, cli_env, ["s3", "cp", f"s3://{bucket}/cli/file.txt", str(dst_path)])
        assert dst_path.read_text(encoding="utf-8") == "hello-from-awscli"

        cli_presign = run_aws_cli(
            endpoint, cli_env, ["s3", "presign", f"s3://{bucket}/cli/file.txt", "--expires-in", "120"]
        )
        p_status, _, p_body = http_request(cli_presign, method="GET")
        assert p_status == 200 and p_body == b"hello-from-awscli", (
            f"presign failed: url={cli_presign!r} status={p_status} body={p_body!r}"
        )

    ver_json = json.loads(
        run_aws_cli(endpoint, cli_env, ["s3api", "get-bucket-versioning", "--bucket", bucket])
    )
    assert ver_json["Status"] == "Enabled"

    cors_json = json.loads(
        run_aws_cli(endpoint, cli_env, ["s3api", "get-bucket-cors", "--bucket", bucket])
    )
    assert cors_json["CORSRules"][0]["ID"] == "boto-cors"

    run_aws_cli(
        endpoint,
        cli_env,
        [
            "s3api",
            "put-object-tagging",
            "--bucket",
            bucket,
            "--key",
            "cli/file.txt",
            "--tagging",
            json.dumps({"TagSet": [{"Key": "source", "Value": "awscli"}]}),
        ],
    )
    tag_json = json.loads(
        run_aws_cli(
            endpoint,
            cli_env,
            ["s3api", "get-object-tagging", "--bucket", bucket, "--key", "cli/file.txt"],
        )
    )
    assert tag_json["TagSet"] == [{"Key": "source", "Value": "awscli"}]

    lc_json = json.loads(
        run_aws_cli(
            endpoint,
            cli_env,
            ["s3api", "get-bucket-lifecycle-configuration", "--bucket", bucket],
        )
    )
    assert lc_json["Rules"][0]["ID"] == "expire-logs"

    run_aws_cli(endpoint, cli_env, ["s3api", "delete-bucket-cors", "--bucket", bucket])
    run_aws_cli(
        endpoint, cli_env, ["s3api", "delete-bucket-lifecycle", "--bucket", bucket]
    )

    # 7. Phase 14 Extended Coverage: HeadBucket, Location, Presigned HEAD & Expiry,
    #    ListObjects V1 & V2 pagination, Checksums, Ranges, Multipart Abort/ListParts,
    #    DeleteObjectTagging, DeleteBucket, Unsupported 501, and Tenant Isolation
    admin.head_bucket(Bucket=bucket)
    assert admin.get_bucket_location(Bucket=bucket)["LocationConstraint"] is None or admin.get_bucket_location(Bucket=bucket)["LocationConstraint"] in ("", "us-east-1")

    head_url = admin.generate_presigned_url(
        "head_object",
        Params={"Bucket": bucket, "Key": "py/hello.txt"},
        ExpiresIn=120,
    )
    h_status, h_headers, _ = http_request(head_url, method="HEAD")
    assert h_status == 200 and "etag" in h_headers

    # Presigned URL expiry (1s expiry -> wait 2.1s -> 403 AccessDenied)
    exp_url = admin.generate_presigned_url(
        "get_object",
        Params={"Bucket": bucket, "Key": "py/hello.txt"},
        ExpiresIn=1,
    )
    time.sleep(2.1)
    exp_status, _, exp_body = http_request(exp_url, method="GET")
    assert exp_status == 403 and b"AccessDenied" in exp_body, (
        f"Expected expired presign 403, got {exp_status} {exp_body!r}"
    )

    # Content-MD5 BadDigest rejection & valid Content-MD5 + Range + ETag
    payload = b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    bad_md5 = base64.b64encode(hashlib.md5(b"wrong").digest()).decode("ascii")
    try:
        admin.put_object(Bucket=bucket, Key="py/bad-md5.txt", Body=payload, ContentMD5=bad_md5)
        raise AssertionError("Expected BadDigest for mismatched Content-MD5")
    except ClientError as exc:
        assert exc.response["Error"]["Code"] in ("BadDigest", "InvalidDigest")

    good_md5 = base64.b64encode(hashlib.md5(payload).digest()).decode("ascii")
    put_ok = admin.put_object(Bucket=bucket, Key="py/ranged.bin", Body=payload, ContentMD5=good_md5)
    assert hashlib.md5(payload).hexdigest() in put_ok["ETag"]
    rng_res = admin.get_object(Bucket=bucket, Key="py/ranged.bin", Range="bytes=-10")
    assert rng_res["Body"].read() == payload[-10:]

    # Pagination: ListObjects (V1) and ListObjectsV2 across multiple keys with delimiter
    for name in ("page/a.txt", "page/b.txt", "page/sub/c.txt", "page/z.txt"):
        admin.put_object(Bucket=bucket, Key=name, Body=name.encode("utf-8"))

    v1_p1 = admin.list_objects(Bucket=bucket, Prefix="page/", Delimiter="/", MaxKeys=2)
    assert v1_p1["IsTruncated"] is True
    v1_p2 = admin.list_objects(
        Bucket=bucket, Prefix="page/", Delimiter="/", Marker=v1_p1["NextMarker"], MaxKeys=2
    )
    v1_keys = [o["Key"] for o in v1_p1.get("Contents", []) + v1_p2.get("Contents", [])]
    v1_prefixes = [p["Prefix"] for p in v1_p1.get("CommonPrefixes", []) + v1_p2.get("CommonPrefixes", [])]
    assert v1_keys == ["page/a.txt", "page/b.txt", "page/z.txt"]
    assert v1_prefixes == ["page/sub/"]

    v2_p1 = admin.list_objects_v2(
        Bucket=bucket, Prefix="page/", MaxKeys=2, StartAfter="page/a.txt", EncodingType="url"
    )
    assert len(v2_p1.get("Contents", [])) == 2

    # Multipart ListParts & AbortMultipartUpload
    ab_mp = admin.create_multipart_upload(Bucket=bucket, Key="py/aborted.bin")
    p1 = admin.upload_part(
        Bucket=bucket, Key="py/aborted.bin", UploadId=ab_mp["UploadId"], PartNumber=1, Body=b"part1"
    )
    listed_parts = admin.list_parts(Bucket=bucket, Key="py/aborted.bin", UploadId=ab_mp["UploadId"])
    assert len(listed_parts["Parts"]) == 1 and listed_parts["Parts"][0]["ETag"] == p1["ETag"]
    admin.abort_multipart_upload(Bucket=bucket, Key="py/aborted.bin", UploadId=ab_mp["UploadId"])

    # DeleteObjectTagging & Bucket CRUD + 501 checks
    admin.delete_object_tagging(Bucket=bucket, Key="cli/file.txt")
    assert admin.get_object_tagging(Bucket=bucket, Key="cli/file.txt")["TagSet"] == []

    for unsupported_call in (
        lambda: admin.delete_objects(Bucket=bucket, Delete={"Objects": [{"Key": "py/ranged.bin"}]}),
        lambda: admin.list_multipart_uploads(Bucket=bucket),
    ):
        try:
            unsupported_call()
            raise AssertionError("Expected 501 NotImplemented")
        except ClientError as exc:
            assert exc.response["ResponseMetadata"]["HTTPStatusCode"] == 501

    # Tenant B strict isolation via Boto3 & AWS CLI
    if b_ak and b_sk:
        tenant_b = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=b_ak,
            aws_secret_access_key=b_sk,
            region_name="us-east-1",
            config=s3_cfg,
        )
        assert bucket not in [b["Name"] for b in tenant_b.list_buckets()["Buckets"]]
        try:
            tenant_b.get_object(Bucket=bucket, Key="py/hello.txt")
            raise AssertionError("Expected Tenant B read on Tenant A bucket to fail")
        except ClientError as exc:
            assert exc.response["ResponseMetadata"]["HTTPStatusCode"] in (403, 404)

    # CreateBucket -> Put -> BucketNotEmpty on Delete -> DeleteObject -> DeleteBucket
    temp_bucket = "py-ephemeral-bkt"
    admin.create_bucket(Bucket=temp_bucket)
    admin.put_object(Bucket=temp_bucket, Key="k.txt", Body=b"x")
    try:
        admin.delete_bucket(Bucket=temp_bucket)
        raise AssertionError("Expected BucketNotEmpty")
    except ClientError as exc:
        assert exc.response["Error"]["Code"] == "BucketNotEmpty"
    admin.delete_object(Bucket=temp_bucket, Key="k.txt")
    admin.delete_bucket(Bucket=temp_bucket)

    print("BOTO3_AND_AWSCLI_COMPAT_OK")


if __name__ == "__main__":
    main()
