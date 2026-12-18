/**
 * The demo account's settings (GET account/settings): the Summit Roofing Co.
 * workflows, task types, lead sources and custom fields, the same as the
 * test fixture, plus the work order workflows. Every status, type and field
 * name the rest of the dataset uses comes from here.
 */

type Status = [id: number, name: string, isActive?: boolean];

function workflow(id: number, objectType: "job" | "contact" | "workorder", name: string, statuses: Status[], isActive = true) {
  return {
    id, object_type: objectType, name, is_active: isActive,
    status: statuses.map(([statusId, statusName, statusActive = true], index) => ({ id: statusId, name: statusName, order: index + 1, is_active: statusActive })),
  };
}

const numbered = (first: number, names: string[]): Status[] => names.map((name, index) => [first + index, name]);

function customField(field: string, title: string, type: string, options: string[] = [], extra: { visible?: boolean; required?: boolean; searchable?: boolean; currency?: boolean } = {}) {
  return {
    field, title, type, visible: extra.visible ?? true, is_currency: extra.currency ?? false, options,
    is_ddn: options.length > 0, is_required: extra.required ?? false, is_searchable: extra.searchable ?? false,
  };
}

export function demoSettings() {
  return {
    workflows: [
      workflow(1, "job", "Retail", [
        ...numbered(101, ["Lead", "Inspection Scheduled", "Estimate Sent", "Signed Contract", "Materials Ordered", "Job Scheduled", "Job Completed",
          "Invoiced", "Paid in Full", "Review Requested", "Lost - Price", "Lost - No Response", "Do Not Contact", "Cancelled"]),
        [115, "Archived", false],
      ]),
      workflow(2, "job", "Insurance", numbered(201, ["Lead", "Inspection Scheduled", "Claim Filed", "Adjuster Meeting", "Claim Approved", "Signed Contract",
        "Materials Ordered", "Job Scheduled", "Job Completed", "Invoiced", "Paid in Full", "Lost - Not Covered", "Cancelled"])),
      workflow(4, "job", "Service", numbered(401, ["Lead", "Estimate Sent", "Signed Contract", "Job Scheduled", "Job Completed", "Invoiced", "Paid in Full",
        "No Work Needed", "Lost - Price"])),
      workflow(5, "job", "Service Plan", numbered(501, ["Signed Contract", "1st Visit Complete", "2nd Visit Complete", "3rd Visit Complete", "4th Visit Complete",
        "Plan Renewed", "Cancelled"])),
      workflow(6, "job", "Storm Response", numbered(601, ["Lead", "Closed"]), false),
      workflow(3, "contact", "Customer", numbered(301, ["Active", "Inactive"])),
      workflow(7, "contact", "Commercial", [[701, "Active"]]),
      workflow(8, "contact", "Vendor", [[801, "Active"]]),
      workflow(9, "workorder", "Roofing", numbered(901, ["New", "Scheduled", "In Progress", "Completed"])),
      workflow(10, "workorder", "Gutters", numbered(1001, ["New", "Completed"])),
      workflow(11, "workorder", "Siding", numbered(1101, ["New", "Completed"])),
    ],
    taskTypes: ([[1, "Task", "Task"], [2, "Appointment", "Appointment"], [3, "Inspection", "Inspection"], [4, "Follow-Up Call", "Call"], [5, "Site Visit", "Visit"],
      [6, "Legacy Task", "Old"]] as const).map(([id, name, short]) => ({
      TaskTypeId: id, TypeName: name, DefaultName: short, Icon: null, HideFromTaskList: false, HideFromCalendarView: false, IsActive: id !== 6,
    })),
    sources: ["Website", "Online Ads", "Referral", "Yard Sign", "Door Knocking", "Repeat Customer", "Home Show", "Old Mailer"].map((name, index) => ({
      JobSourceId: index + 1, SourceName: name, IsActive: name !== "Old Mailer",
    })),
    custom_fields_job: [
      customField("cf_string_21", " Subdivision ", "string", [], { required: true, searchable: true }),
      customField("cf_string_22", "Access Code", "string", [], { required: true }),
      customField("cf_string_23", "Lead Channel", "string", ["Inbound", "Outbound", "Partner"], { required: true }),
      customField("cf_boolean_1", "Attic Vent?", "boolean"),
      customField("cf_date_4", "Install Date", "date"),
      customField("cf_double_1", "Claim Amount", "double", [], { currency: true }),
      customField("cf_long_1", "Squares", "long"),
      customField("cf_string_28", "Trim Colors", "string", ["Black", "Gray", "Brown"]),
      customField("cf_string_24", "Shingle Color", "string"),
      customField("cf_string_25", "Project Manager", "string", ["Taylor Brooks", "Avery Stone"]),
      customField("cf_string_26", "Insurance Carrier", "string"),
      customField("cf_string_27", "Financing", "string", ["Cash", "Financed"]),
      customField("cf_string_5", "Old Hidden Note", "string", [], { visible: false }),
    ],
    custom_fields_contact: [
      customField("cf_string_1", "Neighborhood", "string", [], { required: true }),
      customField("cf_string_6", "Referral Kind", "string", ["Friend", "Agent"]),
      customField("cf_date_2", "Roof Year", "date"),
    ],
    custom_fields_workorder: [] as unknown[],
  };
}

export type DemoSettings = ReturnType<typeof demoSettings>;
