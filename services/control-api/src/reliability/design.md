# Reliability Design Document - SLO-R0
## Design-Only / No Runtime Effect

This document outlines the design for the minimal reliability data model and read-only resource measurement probe, as per SLO-R0. This is a design-only document and has no direct runtime effect. Any schema, code, or policy implementation derived from this design will require its own independent review.

### Closed Three-Table Data Contract
The reliability store will consist of three closed tables:
1.  **`reliability_metrics`**: Stores raw metric data (counts, timestamps, reason classes, resource usage metadata).
2.  **`reliability_incidents`**: Stores incident-related data.
3.  **`reliability_slos`**: Stores configured SLO targets and their current status.

### Forbidden Content/Secret Fields
No prompts, responses, message content, recipient information, document content, log content, or secret-shaped data will be stored. The schema explicitly rejects these fields.

### 35-Day Raw Retention and Rollback Contract
Raw metric data (`reliability_metrics`) will be retained for 35 days. A clear rollback contract will be defined for all migrations.

### Bounded Read Shape
The read API will expose only bounded counts and timestamps, aggregated or summarized, without exposing raw sensitive data.

### Observed Metrics-Route 404 and Cgroup Self-Report
The design acknowledges the observed metrics-route 404 gap. Metrics collection will rely on cgroup self-reporting rather than requesting new Metrics API permissions.
