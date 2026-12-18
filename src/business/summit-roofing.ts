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
    writableJob: [
      { key: "subdivision", label: "Subdivision", type: "string", input: "text" },
      { key: "access_code", label: "Access Code", type: "string", input: "text" },
      { key: "lead_channel", label: "Lead Channel", type: "string", input: "dropdown" },
      { key: "install_date", label: "Install Date", type: "date", input: "date" },
      { key: "shingle_color", label: "Shingle Color", type: "string", input: "text" },
      { key: "project_manager", label: "Project Manager", type: "string", input: "dropdown" },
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
