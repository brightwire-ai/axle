/**
 * Git identity of a coding-runner commit when the deployment does not set one.
 * The name is the axle-runner GitHub App. The email is not a mailbox and not a
 * company address. Operators set RUNNER_AUTHOR_EMAIL to
 * `<bot-user-id>+axle-runner[bot]@users.noreply.github.com` once GitHub assigns
 * that App a user id, so GitHub links the commit to the App.
 */
export const DEFAULT_RUNNER_AUTHOR = Object.freeze({
  name: 'axle-runner[bot]',
  email: 'axle-runner@noreply.invalid',
});
