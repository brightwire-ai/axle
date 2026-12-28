// Kept as a re-export for direct route/test imports; live Hub Pulse uses `/api/hub/model-auth/default-model`
// because middleware 404s every `/api/admin/*` path in `PULSE_MODE=hub`.
export const dynamic = 'force-dynamic';
export { GET, POST } from '@/app/api/hub/model-auth/default-model/route';
