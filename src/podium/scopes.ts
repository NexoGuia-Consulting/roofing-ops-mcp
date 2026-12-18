/**
 * The OAuth scopes the server asks Podium for, separated by spaces. They must be a subset of
 * the scopes ticked on the Podium app. write_appointments is off by default: add it
 * (PODIUM_SCOPES) once the app has it.
 */
export const DEFAULT_PODIUM_SCOPES = [
  "read_locations", "read_organizations", "read_users", "read_contacts", "read_messages",
  "read_phones", "write_messages", "write_contacts",
].join(" ");
