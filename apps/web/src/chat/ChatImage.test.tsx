import { describe, expect, test } from "bun:test";
import { applyLocale } from "@thinkrail/locales/react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatImage, withRetryParam } from "./ChatImage";

const REF = "/session-images/w1/s1/deadbeef";

function renderImage(props?: { lazy?: boolean; testId?: string }): string {
	applyLocale("en", {
		en: { "chat.image.failed": "Image failed to load", "chat.image.retry": "Retry image" },
	});
	return renderToStaticMarkup(<ChatImage src={REF} alt="screenshot" {...(props ?? {})} />);
}

describe("withRetryParam", () => {
	test("the first attempt uses the ref URL verbatim", () => {
		expect(withRetryParam(REF, 0)).toBe(REF);
	});

	test("a retry appends a cache-busting query", () => {
		expect(withRetryParam(REF, 1)).toBe(`${REF}?retry=1`);
	});

	test("an existing query is joined with an ampersand", () => {
		expect(withRetryParam(`${REF}?a=b`, 2)).toBe(`${REF}?a=b&retry=2`);
	});
});

describe("ChatImage", () => {
	test("renders a lazy, async-decoded <img> on the exact ref URL", () => {
		const html = renderImage();
		expect(html).toContain(`src="${REF}"`);
		expect(html).toContain('loading="lazy"');
		expect(html).toContain('decoding="async"');
		expect(html).toContain('alt="screenshot"');
	});

	test("lazy={false} drops the lazy attribute", () => {
		expect(renderImage({ lazy: false })).not.toContain("loading=");
	});

	test("a test id lands on the image element", () => {
		expect(renderImage({ testId: "tool-result-image-thumbnail" })).toContain(
			'data-testid="tool-result-image-thumbnail"',
		);
	});
});
