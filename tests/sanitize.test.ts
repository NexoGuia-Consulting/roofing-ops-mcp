import { describe, expect, it } from "vitest";
import {
  sanitizeContact,
  sanitizeJob,
  sanitizeNote,
  sanitizeTask,
} from "../src/jobnimbus/sanitize.js";

describe("response minimization", () => {
  it("returns operational contact fields and strips unknown fields", () => {
    expect(
      sanitizeContact({
        jnid: "abc",
        first_name: "Jane",
        mobile_phone: "5550100",
        private_financial_data: "must-not-leak",
        secret_token: "must-not-leak",
      }),
    ).toEqual({
      jnid: "abc",
      first_name: "Jane",
      mobile_phone: "5550100",
    });
  });

  it("omits free-form task descriptions", () => {
    expect(
      sanitizeTask({
        jnid: "task1",
        title: "Schedule repair",
        description: "Customer private note",
      }),
    ).toEqual({
      jnid: "task1",
      title: "Schedule repair",
    });
  });

  it("strips confidential nested fields from location, owners, and tags", () => {
    const sanitized = sanitizeContact({
      jnid: "contact-nested",
      first_name: "Ada",
      location: {
        id: 12,
        name: "Main yard",
        ssn: "000-00-0000",
        bank_account: "999999",
        internal_note: "do-not-leak",
      },
      owners: [
        {
          id: "owner-1",
          name: "Ops Lead",
          email: "ops@example.test",
          password: "hunter2",
          ssn: "111-11-1111",
        },
      ],
      tags: [
        {
          id: "tag-1",
          name: "VIP",
          internal_note: "secret-tag-note",
          bank_account: "leak",
        },
      ],
    });

    expect(sanitized).toEqual({
      jnid: "contact-nested",
      first_name: "Ada",
      location: { id: 12, name: "Main yard" },
      owners: [
        { id: "owner-1", name: "Ops Lead", email: "ops@example.test" },
      ],
      tags: [{ id: "tag-1", name: "VIP" }],
    });
    expect(JSON.stringify(sanitized)).not.toMatch(
      /ssn|bank_account|internal_note|password/,
    );
  });

  it("strips confidential nested fields from customer, primary, and related", () => {
    const job = sanitizeJob({
      jnid: "job-nested",
      name: "Roof repair",
      customer: {
        id: "cust-1",
        name: "Sample Customer",
        ssn: "222-22-2222",
        bank_account: "acct-leak",
      },
      primary: {
        id: "prim-1",
        name: "Primary Contact",
        type: "contact",
        password: "nested-secret",
        internal_note: "staff only",
      },
    });
    expect(job).toEqual({
      jnid: "job-nested",
      name: "Roof repair",
      customer: { id: "cust-1", name: "Sample Customer" },
      primary: { id: "prim-1", name: "Primary Contact", type: "contact" },
    });
    expect(JSON.stringify(job)).not.toMatch(
      /ssn|bank_account|password|internal_note/,
    );

    const task = sanitizeTask({
      jnid: "task-nested",
      title: "Call customer",
      related: [
        {
          id: "rel-1",
          name: "Related job",
          type: "job",
          ssn: "333-33-3333",
          bank_account: "rel-bank",
          password: "rel-pass",
          internal_note: "rel-note",
        },
      ],
    });
    expect(task).toEqual({
      jnid: "task-nested",
      title: "Call customer",
      related: [{ id: "rel-1", name: "Related job", type: "job" }],
    });
    expect(JSON.stringify(task)).not.toMatch(
      /ssn|bank_account|password|internal_note/,
    );

    const trimmed = sanitizeTask({
      jnid: "task-internal",
      title: "Inspect roof",
      recid: 7,
      type: "task",
      is_archived: false,
      record_type: 3,
      record_type_name: "Task",
      location: { id: 1, name: "Main" },
      tags: [{ id: "t1", name: "Hot" }],
      owners: [{ id: "u1" }],
    });
    expect(trimmed).toEqual({
      jnid: "task-internal",
      title: "Inspect roof",
      record_type_name: "Task",
      owners: [{ id: "u1" }],
    });

    const note = sanitizeNote({
      jnid: "note-nested",
      note: "Called customer",
      primary: {
        id: "job-9",
        name: "Job Nine",
        ssn: "444-44-4444",
        password: "note-pass",
      },
      related: [
        {
          id: "c-1",
          type: "contact",
          bank_account: "note-bank",
          internal_note: "hidden",
        },
      ],
    });
    expect(note).toEqual({
      jnid: "note-nested",
      note: "Called customer",
      primary: { id: "job-9", name: "Job Nine" },
      related: [{ id: "c-1", type: "contact" }],
    });
    expect(JSON.stringify(note)).not.toMatch(
      /ssn|bank_account|password|internal_note/,
    );
  });

  it("filters sales_rep instead of copying the whole object", () => {
    const contact = sanitizeContact({
      jnid: "sr-contact",
      first_name: "Sam",
      sales_rep: {
        id: "rep-1",
        name: "Rep Name",
        email: "rep@example.test",
        ssn: "555-55-5555",
        bank_account: "rep-bank",
        password: "rep-pass",
        internal_note: "quota notes",
        salary: 120000,
      },
      sales_rep_name: "Rep Name",
    });
    expect(contact).toEqual({
      jnid: "sr-contact",
      first_name: "Sam",
      sales_rep: {
        id: "rep-1",
        name: "Rep Name",
        email: "rep@example.test",
      },
      sales_rep_name: "Rep Name",
    });
    expect(JSON.stringify(contact)).not.toMatch(
      /ssn|bank_account|password|internal_note|salary/,
    );

    const job = sanitizeJob({
      jnid: "sr-job",
      name: "Install",
      sales_rep: "rep-as-string-id",
    });
    expect(job.sales_rep).toBe("rep-as-string-id");
  });

  it("drops nested junk under allowed leaf keys like owners[].id", () => {
    const sanitized = sanitizeContact({
      jnid: "deep-leak",
      owners: [
        {
          id: {
            value: "owner-obj",
            ssn: "666-66-6666",
            bank_account: "nested-bank",
            password: "nested-pass",
          },
          name: "Owner Label",
          email: "owner@example.test",
          jnid: { fake: true, internal_note: "hidden-jnid" },
        },
      ],
      location: {
        id: { nested: "loc-id", ssn: "777-77-7777" },
        name: "Yard",
      },
      tags: [
        {
          id: { tagSecret: "x", bank_account: "tag-bank" },
          name: "Hot",
        },
      ],
    });

    expect(sanitized).toEqual({
      jnid: "deep-leak",
      owners: [{ name: "Owner Label", email: "owner@example.test" }],
      location: { name: "Yard" },
      tags: [{ name: "Hot" }],
    });
    expect(JSON.stringify(sanitized)).not.toMatch(
      /ssn|bank_account|password|internal_note|tagSecret|nested/,
    );
  });

  it("drops wrong types at top level and nested leaves", () => {
    const contact = sanitizeContact({
      jnid: { not: "a-string", ssn: "888-88-8888" },
      first_name: 42,
      is_active: "yes",
      recid: "12",
      mobile_phone: ["555"],
      email: { address: "a@b.test", password: "x" },
      sales_rep: true,
      owners: "not-an-array",
      tags: { id: 1 },
    });
    expect(contact).toEqual({
      owners: [],
      tags: [],
    });
    expect(JSON.stringify(contact)).not.toMatch(/ssn|password/);

    const task = sanitizeTask({
      jnid: "typed-task",
      title: "Ok",
      is_completed: 1,
      priority: "high",
      related: { id: "solo" },
    });
    expect(task).toEqual({
      jnid: "typed-task",
      title: "Ok",
      related: [],
    });
  });
});
