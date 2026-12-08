// Who counts as an admin. One list, read from ADMIN_EMAILS, so adding a person
// is an environment change rather than a deploy.
//
// The same two lines are inlined in eight route files and the middleware. This
// module is the one copy new code should use; the others are left alone rather
// than touched in a change about passwords.
export function adminEmails() {
  return (process.env.ADMIN_EMAILS || 'sez@carmelvalley.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function isAdminEmail(email) {
  return !!email && adminEmails().includes(email.toLowerCase());
}
