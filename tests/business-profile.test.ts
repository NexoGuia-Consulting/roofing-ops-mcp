import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BUSINESS_PROFILE, COMPANY, OFFICE_TIME_ZONE, defineBusinessProfile, type BusinessProfile, type StatusCategoryRules, type WritableCustomField } from "../src/business/profile.js";
import { WRITABLE_JOB_CUSTOM_FIELDS, customFieldsSchemaFor } from "../src/jobnimbus/job-update.js";
import { serviceTechnicianNote } from "../src/jobnimbus/work-order-create.js";
import { BUSINESS_RULES, businessRules, lostRuleText, numberWord, statusCategory } from "../src/business/rules.js";
import { SUMMIT_ROOFING } from "../src/business/summit-roofing.js";

const ROOT = join(__dirname, "..");

/** A mutable copy of the profile in use, for one invalid variant per test. */
const draft = (): any => structuredClone(SUMMIT_ROOFING);
const define = (profile: unknown) => () => defineBusinessProfile(profile as BusinessProfile);

describe("business profile", () => {
  it("validates and is frozen in depth", () => {
    expect(BUSINESS_PROFILE).toBe(SUMMIT_ROOFING);
    expect(COMPANY).toBe(BUSINESS_PROFILE.company);
    expect(OFFICE_TIME_ZONE).toBe(BUSINESS_PROFILE.officeTimeZone);
    expect(Object.isFrozen(BUSINESS_PROFILE)).toBe(true);
    expect(Object.isFrozen(BUSINESS_PROFILE.statusCategories.closedWon)).toBe(true);
    expect(Object.isFrozen(BUSINESS_PROFILE.customFields.writableJob[0])).toBe(true);
    expect(Object.isFrozen(BUSINESS_PROFILE.workOrders.serviceForm)).toBe(true);
    expect(() => { (BUSINESS_PROFILE.statusCategories.lost as unknown as string[]).push("Gone"); }).toThrow(TypeError);
  });

  it("accepts a valid copy and returns it frozen", () => {
    const copy = draft();
    expect(defineBusinessProfile(copy)).toBe(copy);
    expect(Object.isFrozen(copy.reports)).toBe(true);
  });

  it.each([
    ["an unknown time zone", (p: any) => { p.officeTimeZone = "Mars/Olympus_Mons"; }, "officeTimeZone"],
    ["a time zone that is not an IANA name", (p: any) => { p.officeTimeZone = "EST\"; alert(1)"; }, "officeTimeZone"],
    ["an invalid reader field ID", (p: any) => { p.customFields.readerFields.job.other = "Something"; }, "customFields.readerFields.job"],
    ["a duplicate write target", (p: any) => { p.customFields.writableJob[1].systemKey = "cf_string_21"; }, "customFields.writableJob.1.systemKey"],
    ["a duplicate custom field key", (p: any) => { p.customFields.writableJob[1].key = p.customFields.writableJob[0].key; }, "customFields.writableJob.1.key"],
    ["a custom field key that is not snake_case", (p: any) => { p.customFields.writableJob[0].key = "accessCode"; }, "customFields.writableJob.0.key"],
    ["two labels that match under key()", (p: any) => { p.customFields.writableJob[1].label = `${p.customFields.writableJob[0].label.toUpperCase()}!`; }, "customFields.writableJob.1.label"],
    ["a date field whose input is not date", (p: any) => { p.customFields.writableJob.find((f: { type: string }) => f.type === "date").input = "text"; }, "input"],
    ["no writable custom field", (p: any) => { p.customFields.writableJob = []; }, "customFields.writableJob"],
    ["a status in two categories", (p: any) => { p.statusCategories.closed.push(p.statusCategories.closedWon[0].toLowerCase()); }, "statusCategories.closed"],
    ["a closed status that starts with a lost prefix", (p: any) => { p.statusCategories.closed.push("Lost Cause Archive"); }, "lost prefix"],
    ["a closed_won status that starts with a lost prefix", (p: any) => { p.statusCategories.closedWon.push("lost-and-found"); }, "lost prefix"],
    ["no lost prefix", (p: any) => { p.statusCategories.lostPrefixes = []; }, "statusCategories.lostPrefixes"],
    ["zero follow-up days", (p: any) => { p.reports.estimateFollowupDays = 0; }, "reports.estimateFollowupDays"],
    ["too many follow-up days", (p: any) => { p.reports.estimateFollowupDays = 91; }, "reports.estimateFollowupDays"],
    ["fractional follow-up days", (p: any) => { p.reports.estimateFollowupDays = 6.5; }, "reports.estimateFollowupDays"],
    ["Photo as an open file type", (p: any) => { p.files.openTypes.push("photo"); }, "Photo"],
    ["a duplicate open file type", (p: any) => { p.files.openTypes.push(p.files.openTypes[0].toUpperCase()); }, "files.openTypes"],
    ["a service form whose last line does not end with a colon", (p: any) => { p.workOrders.serviceForm.push("SIGNATURE"); }, "workOrders.serviceForm"],
    ["a service form with two {date}", (p: any) => { p.workOrders.serviceForm[1] = "DONE ON {date}:"; p.workOrders.serviceForm[0] = "VISIT {date}"; }, "{date}"],
    ["a service form line with a line break", (p: any) => { p.workOrders.serviceForm[0] = "VISIT\nDAY"; }, "workOrders.serviceForm.0"],
    ["a multi-line finance policy", (p: any) => { p.instructions.financePolicy = "one\ntwo"; }, "instructions.financePolicy"],
    ["an unknown key", (p: any) => { p.reports.extra = 1; }, "reports"],
    ["a status name with a trailing line break", (p: any) => { p.reports.estimateStatus = `${p.reports.estimateStatus}\n`; }, "reports.estimateStatus"],
    ["a label with a trailing space", (p: any) => { p.customFields.writableJob[0].label = `${p.customFields.writableJob[0].label} `; }, "customFields.writableJob.0.label"],
    ["a service form whose last line ends with a colon and a line break", (p: any) => { p.workOrders.serviceForm[p.workOrders.serviceForm.length - 1] = "NOTES:\n"; }, "workOrders.serviceForm"],
    ["an unknown phone field", (p: any) => { p.contacts.defaultPhoneField = "fax"; }, "contacts.defaultPhoneField"],
  ])("rejects %s", (_name, mutate, where) => {
    const profile = draft();
    mutate(profile);
    expect(define(profile)).toThrow(/^Invalid business profile: /);
    expect(define(profile)).toThrow(where);
  });
});

describe("business rules from the profile", () => {
  const RULES: StatusCategoryRules = {
    lostPrefixes: ["Gone", "Dead"],
    lost: ["Never Again", "Moved Away"],
    closedWon: ["Done Deal"],
    closed: ["Shelved"],
  };

  it.each([
    ["Gone - Price", "lost"], ["dead lead", "lost"], ["never-again", "lost"], ["Moved Away", "lost"],
    ["DONE DEAL", "closed_won"], ["Shelved", "closed"], ["Lost - Price", "open"], ["Paid in Full", "open"],
  ])("statusCategory with injected rules: %s -> %s", (name, category) => {
    expect(statusCategory(name, RULES)).toBe(category);
  });

  it("describes injected lost rules", () => {
    expect(lostRuleText(RULES)).toBe("every status starting with \"Gone\" or \"Dead\", plus \"Never Again\" and \"Moved Away\"");
    expect(lostRuleText({ ...RULES, lost: [] })).toBe("every status starting with \"Gone\" or \"Dead\"");
    expect(lostRuleText()).toBe(lostRuleText(BUSINESS_PROFILE.statusCategories));
  });

  it("builds the rules from any profile", () => {
    const profile = draft();
    profile.statusCategories = RULES;
    profile.officeTimeZone = "America/Chicago";
    profile.reports.estimateFollowupDays = 10;
    profile.instructions.extraRules = ["Call before noon."];
    const rules = businessRules(defineBusinessProfile(profile));
    expect(rules[0]).toContain("office time (America/Chicago)");
    expect(rules).toContain(`Job status category: ${lostRuleText(RULES)}, is lost.`);
    expect(rules).toContain("Job status category: \"Done Deal\" is closed_won.");
    expect(rules).toContain("Job status category: \"Shelved\" is closed (not won); every other status is open.");
    expect(rules).toContain("An estimate sent 10 or more days ago and not signed is due for follow-up.");
    expect(rules.at(-1)).toBe("Call before noon.");
    expect(BUSINESS_RULES).toEqual(businessRules(BUSINESS_PROFILE));
    expect(Object.isFrozen(BUSINESS_RULES)).toBe(true);
  });

  it("writes small counts as words", () => {
    expect([0, 1, 6, 12, 13].map(numberWord)).toEqual(["zero", "one", "six", "twelve", "13"]);
  });
});

describe("office time zone outside src", () => {
  // tests/evals-run.test.ts and tests/evals-compare.test.ts check the behavior with another profile.
  it.each(["scripts/evals/run.mjs", "scripts/evals/compare.mjs"])("%s imports the profile's time zone and copies no company value", (file) => {
    const source = readFileSync(join(ROOT, file), "utf8");
    expect(source).toMatch(/import \{[^}]*\bOFFICE_TIME_ZONE\b[^}]*\} from "\.\.\/\.\.\/src\/business\/profile\.ts";/);
    expect(source).not.toContain(OFFICE_TIME_ZONE);
    expect(source).not.toContain(COMPANY.name);
  });
});

describe("office time zone in the send card", () => {
  it("puts the profile's zone in the card script and leaves no template hole", async () => {
    const { SEND_CARD_HTML } = await import("../src/ui/send-card-view.js");
    expect(SEND_CARD_HTML).toContain(`var OFFICE = ${JSON.stringify(OFFICE_TIME_ZONE)};`);
    expect(SEND_CARD_HTML).not.toContain("${");
  });
});

describe("profile-driven custom fields", () => {
  const SYNTHETIC: WritableCustomField[] = [
    { key: "crew_size", label: "Crew Size", type: "string", input: "dropdown" },
    { key: "walkthrough_on", label: "Walkthrough On", type: "date", input: "date" },
  ];

  it("customFieldsSchemaFor builds one key per field and refuses any other", () => {
    const schema = customFieldsSchemaFor(SYNTHETIC);
    const json = z.toJSONSchema(schema, { io: "input" }) as { properties: Record<string, { description?: string }>; additionalProperties: unknown };
    expect(Object.keys(json.properties)).toEqual(["crew_size", "walkthrough_on"]);
    expect(json.additionalProperties).toBe(false);
    expect(json.properties.crew_size?.description).toBe("Crew Size: one of its JobNimbus options");
    expect(json.properties.walkthrough_on?.description).toBe("Walkthrough On as YYYY-MM-DD (office time)");
    expect(schema.safeParse({ crew_size: "Two", walkthrough_on: "2026-06-15" }).success).toBe(true);
    expect(schema.safeParse({ walkthrough_on: null }).success).toBe(true);
    expect(schema.safeParse({ walkthrough_on: "06/15/2026" }).success).toBe(false);
    expect(schema.safeParse({ gate: "1234" }).success).toBe(false);
  });

  it("the writable fields follow the profile in use", () => {
    expect(Object.keys(WRITABLE_JOB_CUSTOM_FIELDS)).toEqual(BUSINESS_PROFILE.customFields.writableJob.map((field) => field.key));
    expect(Object.isFrozen(WRITABLE_JOB_CUSTOM_FIELDS)).toBe(true);
  });
});

describe("profile-driven work orders", () => {
  it("serviceTechnicianNote fills an injected form", () => {
    const form = ["VISIT {date}", "CREW:", "REMARKS:"];
    expect(serviceTechnicianNote("06/15/2026", undefined, form)).toBe("VISIT 06/15/2026\n\nCREW:\n\nREMARKS:");
    expect(serviceTechnicianNote("06/15/2026", "  Ring twice\nDog in yard", form)).toBe("VISIT 06/15/2026\n\nCREW:\n\nREMARKS: Ring twice\nDog in yard");
    expect(serviceTechnicianNote("06/15/2026", "x", ["NO DATE", "NOTES:"])).toBe("NO DATE\n\nNOTES: x");
  });

  it("the default form is the profile's", () => {
    const expected = BUSINESS_PROFILE.workOrders.serviceForm.join("\n\n").replace("{date}", "06/15/2026");
    expect(serviceTechnicianNote("06/15/2026")).toBe(expected);
  });
});

it.each([
  { cf_string_22: "Subdivision" },
  { cf_string_98: "access-code" },
  { cf_string_98: "CF STRING 22" },
])("rejects contradictory reader identities %j", entry => {
  const profile = draft();
  Object.assign(profile.customFields.readerFields.job, entry);
  expect(define(profile)).toThrow(/readerFields/);
});
