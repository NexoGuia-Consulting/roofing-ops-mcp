import type { BusinessProfile } from "./profile.js";

/**
 * The business profile of the fictional Summit Roofing Co. This is the only
 * file to edit to adapt the server to another company.
 */
export const SUMMIT_ROOFING = {
  company: {
    name: "Summit Roofing Co.",
    serverDisplayName: "Roofing Ops MCP",
    adminContact: "the Roofing Ops MCP administrator",
  },
  officeTimeZone: "America/New_York",
  statusCategories: {
    lostPrefixes: ["Lost"],
    lost: ["Do Not Contact"],
    closedWon: ["Paid in Full", "Review Requested", "Plan Renewed"],
    closed: ["Closed", "Archived", "Cancelled", "No Work Needed"],
  },
  reports: { signedStatus: "Signed Contract", estimateStatus: "Estimate Sent", estimateFollowupDays: 7 },
  contacts: { defaultWorkflow: "Customer", defaultStatus: "Active", defaultPhoneField: "home_phone" },
  customFields: {
    // Reviewed key and label pairs for readers. Narrow editors also see their writable job fields.
    readerFields: {
      job: {
        cf_string_21: "Subdivision", cf_string_23: "Lead Channel", cf_boolean_1: "Attic Vent?",
        cf_date_4: "Install Date", cf_long_1: "Squares", cf_string_28: "Trim Colors",
        cf_string_24: "Shingle Color", cf_string_25: "Project Manager",
      },
      contact: { cf_string_1: "Neighborhood", cf_string_6: "Referral Kind", cf_date_2: "Roof Year" },
    },
    writableJob: [
      { key: "subdivision", systemKey: "cf_string_21", label: "Subdivision", type: "string", input: "text" },
      { key: "access_code", systemKey: "cf_string_22", label: "Access Code", type: "string", input: "text" },
      { key: "lead_channel", systemKey: "cf_string_23", label: "Lead Channel", type: "string", input: "dropdown" },
      { key: "install_date", systemKey: "cf_date_4", label: "Install Date", type: "date", input: "date" },
      { key: "shingle_color", systemKey: "cf_string_24", label: "Shingle Color", type: "string", input: "text" },
      { key: "project_manager", systemKey: "cf_string_25", label: "Project Manager", type: "string", input: "dropdown" },
    ],
    hiddenLabels: [],
  },
  files: { openTypes: ["Document", "Permit", "HOA Approval", "Measurement Report", "Inspection Report"] },
  workOrders: {
    type: "Roofing",
    status: "New",
    laborProduct: "Subcontractor Labor",
    serviceForm: ["SERVICE VISIT {date}", "ARRIVED:", "LEFT:", "WORK DONE:", "NOTES:"],
  },
  podium: { jobNimbusIdAttribute: "JNID" },
  instructions: { financePolicy: "Budgets may include commissions: share them only with users who need them.", extraRules: [] },
} as const satisfies BusinessProfile;
