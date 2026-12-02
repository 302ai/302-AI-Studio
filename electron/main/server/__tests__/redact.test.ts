import { describe, expect, it } from "vitest";
import {
	describeRequestForLog,
	maskSecret,
	redactHeaders,
	redactString,
	redactValue,
} from "../redact";

describe("maskSecret", () => {
	it("marks missing and empty values", () => {
		expect(maskSecret(undefined)).toBe("<missing>");
		expect(maskSecret(null)).toBe("<missing>");
		expect(maskSecret("   ")).toBe("<empty>");
	});

	it("fully masks short secrets and fingerprints longer ones", () => {
		expect(maskSecret("short")).toBe("***");
		expect(maskSecret("sk-1234567890")).toBe("sk-***90");
	});
});

describe("redactString", () => {
	it("redacts bearer tokens", () => {
		expect(redactString("Authorization: Bearer sk-very-secret-token")).not.toContain(
			"very-secret-token",
		);
		expect(redactString("Authorization: Bearer sk-very-secret-token")).toContain("Bearer ***");
	});

	it("redacts sk- style keys", () => {
		expect(redactString("key=sk-abcdef123456")).not.toContain("abcdef123456");
	});

	it("redacts secret query parameters", () => {
		const redacted = redactString("https://x.example/?apikey=supersecret&foo=bar");
		expect(redacted).not.toContain("supersecret");
		expect(redacted).toContain("foo=bar");
	});
});

describe("redactValue", () => {
	it("redacts credential-keyed object fields recursively", () => {
		const redacted = redactValue({
			providerType: "302ai",
			model: "claude",
			apiKey: "sk-secret-value-123",
			nested: { Authorization: "Bearer token-value-123" },
			list: ["safe", "sk-another-secret-1"],
		});

		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain("sk-secret-value-123");
		expect(serialized).not.toContain("token-value-123");
		expect(serialized).not.toContain("sk-another-secret-1");
		expect(serialized).toContain("302ai");
		expect(serialized).toContain("claude");
	});

	it("handles circular references without throwing", () => {
		const value: Record<string, unknown> = { apiKey: "sk-secret-123456" };
		value.self = value;

		expect(() => JSON.stringify(redactValue(value))).not.toThrow();
		expect(JSON.stringify(redactValue(value))).toContain("Circular");
	});

	it("redacts error messages", () => {
		const redacted = redactValue(new Error("failed with Bearer abc123secret")) as {
			message: string;
		};
		expect(redacted.message).not.toContain("abc123secret");
	});
});

describe("redactHeaders", () => {
	it("keeps header names but masks credentials", () => {
		const headers = redactHeaders({
			Authorization: "Bearer supersecret",
			"Content-Type": "application/json",
		});

		expect(headers.Authorization).not.toContain("supersecret");
		expect(headers["Content-Type"]).toBe("application/json");
	});
});

describe("describeRequestForLog", () => {
	it("includes safe context and a masked key", () => {
		const description = describeRequestForLog({
			model: "gpt-4o",
			baseUrl: "https://api.example.com?apikey=secret",
			apiKey: "sk-abcdef123456",
			messages: [{}, {}],
		});

		const serialized = JSON.stringify(description);
		expect(serialized).not.toContain("sk-abcdef123456");
		expect(serialized).not.toContain("apikey=secret");
		expect(description.model).toBe("gpt-4o");
		expect(description.messageCount).toBe(2);
	});
});
