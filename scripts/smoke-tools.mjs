/**
 * The tools each kind of server must list, written by hand on purpose: the smoke scripts compare
 * them with what the built server answers, so a tool added or lost by mistake is seen.
 */

export const readonlyTools = [
  "ops_connection_info",
  "ops_reference",
  "jobnimbus_get_contact",
  "jobnimbus_get_job",
  "jobnimbus_get_task",
  "jobnimbus_search_jobs",
  "jobnimbus_get_job_context",
  "jobnimbus_list_job_notes",
  "jobnimbus_get_users",
  "jobnimbus_list_job_files",
  "jobnimbus_get_job_file",
  "jobnimbus_jobs_by_status",
  "jobnimbus_find_contacts",
  "jobnimbus_find_tasks",
  "ops_recent_activity",
  "jobnimbus_schedule",
];

export const opsWriteTools = [
  "jobnimbus_create_contact",
  "jobnimbus_create_job",
  "jobnimbus_create_note",
  "jobnimbus_create_task",
  "jobnimbus_deactivate_task",
  "jobnimbus_update_job",
  "jobnimbus_create_work_order",
  "jobnimbus_update_job_status",
  "jobnimbus_update_note",
  "jobnimbus_update_task",
];

export const financeReadTools = [
  "jobnimbus_get_finance_record",
  "jobnimbus_list_finance_records",
  "jobnimbus_get_job_financials",
  "jobnimbus_list_products",
  "jobnimbus_signed_contracts_report",
  "jobnimbus_estimate_followups",
  "jobnimbus_invoices_report",
  "jobnimbus_sales_report",
];

/** Offered only with a Podium account: the demo here, the remote server in production. */
export const podiumTools = [
  "ops_customer_360",
  "podium_list_locations",
  "podium_list_users",
  "podium_get_contact",
  "podium_list_contacts",
  "podium_list_conversations",
  "podium_get_conversation",
  "podium_unanswered_conversations",
  "podium_list_calls",
  "podium_get_call",
  "podium_send_message",
  "podium_preview_message",
  "podium_send_approved_message",
  "podium_cancel_message_draft",
  "podium_message_draft_status",
  "podium_create_conversation_note",
  "podium_create_contact",
  "podium_update_contact",
];
