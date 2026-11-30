import { describe, expect, it } from "vitest";

import {
  REDACTED_PLACEHOLDER,
  redactLogFields,
  redactLogRecord,
  redactLogText,
} from "./redact";

const OPENSSH_KEY = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
  "QyNTUxOQAAACDexamplekeymaterialexamplekeymaterialexampleke",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\n");

describe("redactLogText", () => {
  it("removes api keys, github tokens and bearer credentials", () => {
    const result = redactLogText(
      "key sk-proj-abc123def456ghi789 jwt ghp_abcdefghijklmnopqrstuvwxyz0123 auth Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature",
    );
    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain("sk-proj-abc123def456ghi789");
    expect(result.text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(result.text).not.toContain("eyJhbGciOiJIUzI1NiJ9.payload.signature");
    expect(result.text).toContain("sk-");
    expect(result.text).toContain("ghp_");
    expect(result.text).toContain("Bearer");
  });

  it("redacts password-like assignments while preserving the key and separator", () => {
    const result = redactLogText("DATABASE_PASSWORD=hunter2 password: 's3cret' token=abc123");
    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain("hunter2");
    expect(result.text).not.toContain("s3cret");
    expect(result.text).not.toContain("abc123");
    expect(result.text).toContain("DATABASE_PASSWORD=");
    expect(result.text).toContain("password: ");
    expect(result.text).toContain("token=");
  });

  it("redacts private key blocks entirely", () => {
    const result = redactLogText(`before\n${OPENSSH_KEY}\nafter`);
    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain("b3BlbnNzaC1rZXk");
    expect(result.text).not.toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(result.text).toContain("before");
    expect(result.text).toContain("after");
  });

  it("redacts DSN and URL userinfo passwords", () => {
    const result = redactLogText(
      "postgres://delivery:pa55word@db.internal:5432/app and mysql://root:rootpw@mysql.local/prod",
    );
    expect(result.redacted).toBe(true);
    expect(result.text).not.toContain("pa55word");
    expect(result.text).not.toContain("rootpw");
    expect(result.text).toContain("postgres://delivery:");
    expect(result.text).toContain("@db.internal:5432/app");
  });

  it("keeps benign text untouched and reports no redaction", () => {
    const text = "worker HT100143 attempt-1 finished with 0 failures in 12s";
    const result = redactLogText(text);
    expect(result).toEqual({ text, redacted: false });
  });
});

describe("redactLogFields", () => {
  it("redacts sensitive keys recursively and preserves structure", () => {
    const result = redactLogFields({
      taskShortId: "HT100143",
      auth: { password: "hunter2", token: "ghp_abcdefghijklmnopqrstuvwxyz0123", model: "gpt-5.2" },
      list: [{ apiKey: "sk-proj-abc123def456ghi789" }, { count: 3 }],
      nested: { details: { client_secret: "s3cret" } },
    });
    expect(result.redacted).toBe(true);
    const value = result.value as Record<string, unknown>;
    expect(value.taskShortId).toBe("HT100143");
    expect((value.auth as Record<string, unknown>).password).toBe(REDACTED_PLACEHOLDER);
    expect((value.auth as Record<string, unknown>).token).toBe(REDACTED_PLACEHOLDER);
    expect((value.auth as Record<string, unknown>).model).toBe("gpt-5.2");
    expect(((value.list as Record<string, unknown>[])[0]).apiKey).toBe(REDACTED_PLACEHOLDER);
    expect(((value.list as Record<string, unknown>[])[1]).count).toBe(3);
    expect(
      (((value.nested as Record<string, unknown>).details) as Record<string, unknown>).client_secret,
    ).toBe(REDACTED_PLACEHOLDER);
    expect(JSON.stringify(result.value)).not.toContain("hunter2");
    expect(JSON.stringify(result.value)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
  });

  it("also redacts value patterns under innocent keys", () => {
    const result = redactLogFields({ note: "set Authorization: Bearer abc.def.ghi and sk-live-123456789" });
    expect(result.redacted).toBe(true);
    expect(JSON.stringify(result.value)).not.toContain("abc.def.ghi");
    expect(JSON.stringify(result.value)).not.toContain("sk-live-123456789");
  });

  it("survives cycles and deep structures without throwing", () => {
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;
    const result = redactLogFields(cyclic);
    expect(result.redacted).toBe(true);
    expect(JSON.stringify(result.value)).toContain("root");
  });

  it("redacts the message and sets the record flag", () => {
    const record = redactLogRecord({
      seq: 7,
      ts: "2026-11-04T09:00:00.000Z",
      level: "warn",
      stream: "stderr",
      attempt: "attempt-1",
      message: "request failed with token=abc123 and password=hunter2",
      fields: { token: "ghp_abcdefghijklmnopqrstuvwxyz0123", status: 401 },
    });
    expect(record.redacted).toBe(true);
    expect(record.message).not.toContain("abc123");
    expect(record.message).not.toContain("hunter2");
    expect(record.message).toContain("request failed");
    expect(record.fields?.status).toBe(401);
    expect(JSON.stringify(record)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
  });

  it("leaves a record without sensitive content untouched", () => {
    const source = {
      seq: 1,
      ts: "2026-11-04T09:00:00.000Z",
      level: "info" as const,
      stream: "stdout" as const,
      attempt: "attempt-1",
      message: "hello",
      fields: { step: 1 },
    };
    const record = redactLogRecord(source);
    expect(record.redacted).toBeUndefined();
    expect(record).toEqual(source);
  });
});
