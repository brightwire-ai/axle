// render.performed / render.refused as one JSON line on stdout (collected by the cluster's log pipeline). Identity,
// tenant, kind, sizes, hashes and timings only: never the source, the HTML, or any output bytes (PRD N2). The
// Control API writes the tenant audit row (tenants_audit) for the agent path; this line is the service's own record
// and the only one for module callers (P4).

export function createAuditLog(write = (line) => process.stdout.write(line)) {
  return (event, fields) => {
    write(
      `${JSON.stringify({ ts: new Date().toISOString(), level: event === 'render.performed' ? 'info' : 'warn', event, ...fields })}\n`,
    );
  };
}
