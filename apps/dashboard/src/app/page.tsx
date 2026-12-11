export default function HomePage() {
  return (
    <main
      style={{
        maxWidth: "48rem",
        margin: "4rem auto",
        padding: "0 1.5rem",
        lineHeight: 1.6,
      }}
    >
      <h1 style={{ fontSize: "2rem", marginBottom: "0.5rem" }}>BuckIt Control Plane</h1>
      <p style={{ color: "#9da7b3", marginTop: 0 }}>
        Phase 2 identity &amp; multi-tenant foundation is active (users, sessions, organizations,
        memberships, roles, projects, and audit events). Storage buckets and S3 gateway features are
        scheduled for later phases.
      </p>
      <section
        style={{
          marginTop: "2rem",
          padding: "1.25rem",
          border: "1px solid #243042",
          borderRadius: "8px",
          backgroundColor: "#111826",
        }}
      >
        <h2 style={{ fontSize: "1.1rem", marginTop: 0 }}>Operational &amp; Auth Endpoints</h2>
        <ul style={{ marginBottom: 0 }}>
          <li>
            <code>GET /healthz</code> — process liveness probe
          </li>
          <li>
            <code>GET /readyz</code> — PostgreSQL and optional Redis readiness probe
          </li>
          <li>
            <code>/api/auth/*</code> &amp; <code>/api/v1/*</code> — served by{" "}
            <code>management-api</code> (default port <code>3001</code>)
          </li>
        </ul>
      </section>
    </main>
  );
}
