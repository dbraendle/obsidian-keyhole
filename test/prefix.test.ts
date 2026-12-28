import { describe, expect, it } from "vitest";
import { prefixProblem, suggestedPrefix } from "../src/prefix";

describe("folder in storage", () => {
	it("may be empty (the top level), never unusable", () => {
		expect(prefixProblem("")).toBeNull();
		expect(prefixProblem("  / // ")).toBeNull();
		expect(prefixProblem("notes")).toBeNull();
		expect(prefixProblem("team/notes/")).toBeNull();
		expect(prefixProblem("my vault")).toBe("invalid");
		expect(prefixProblem("a/../b")).toBe("invalid");
		expect(prefixProblem(".hidden")).toBe("invalid");
	});

	it("suggests a usable folder from the vault's name", () => {
		expect(suggestedPrefix("My Vault")).toBe("my-vault/");
		expect(suggestedPrefix("Größe & Übung")).toBe("grosse-ubung/");
		expect(suggestedPrefix("Notes")).toBe("notes/");
		expect(suggestedPrefix("...")).toBe("vault/");
		expect(suggestedPrefix("")).toBe("vault/");
		for (const name of ["My Vault", "Größe & Übung", "--x--", "日本語", "a".repeat(100)]) {
			expect(prefixProblem(suggestedPrefix(name))).toBeNull();
		}
	});
});
