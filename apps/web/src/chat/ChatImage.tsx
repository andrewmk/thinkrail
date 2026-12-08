import { RiErrorWarningLine as CircleAlert } from "@remixicon/react";
import { useT } from "@thinkrail/locales/react";
import { cn } from "@thinkrail/ui/utils";
import { useState } from "react";

/**
 * A transcript image whose bytes may be fetched on demand: it rests on a
 * placeholder surface until the bytes arrive, and a failed load swaps in a
 * compact error chip (the app's error-chip language) whose click refetches
 * with a cache-busting query — the ref URL's bytes never change, so a failed
 * fetch is a connection hiccup, never bad content.
 */
/**
 * The first attempt uses the ref URL verbatim; a retry appends a cache-busting
 * query so a flaky network or proxy cache is bypassed. The server ignores the
 * query — the bytes are content-addressed by the path.
 */
export function withRetryParam(src: string, attempt: number): string {
	if (attempt === 0) return src;
	return `${src}${src.includes("?") ? "&" : "?"}retry=${attempt}`;
}

export function ChatImage({
	src,
	alt,
	className,
	testId,
	lazy = true,
}: {
	src: string;
	alt: string;
	className?: string;
	testId?: string;
	/** Offscreen transcript images defer their fetch until scrolled near. */
	lazy?: boolean;
}) {
	const t = useT();
	const [attempt, setAttempt] = useState(0);
	const [failed, setFailed] = useState(false);
	if (failed) {
		return (
			<button
				type="button"
				{...(testId ? { "data-testid": testId } : {})}
				data-role="chat-image-error"
				aria-label={t("chat.image.retry")}
				title={t("chat.image.retry")}
				onClick={() => {
					setFailed(false);
					setAttempt((n) => n + 1);
				}}
				className={cn(
					"flex max-w-full items-center gap-8 rounded-sm border border-feedback-error-muted bg-container-elevated-bg px-12 py-8 text-text-default",
					className,
				)}
			>
				<CircleAlert className="size-12 shrink-0 text-feedback-error" aria-hidden />
				<span className="truncate">{t("chat.image.failed")}</span>
			</button>
		);
	}
	return (
		<img
			{...(testId ? { "data-testid": testId } : {})}
			src={withRetryParam(src, attempt)}
			alt={alt}
			loading={lazy ? "lazy" : undefined}
			decoding="async"
			onError={() => setFailed(true)}
			className={cn("bg-sunken", className)}
		/>
	);
}
