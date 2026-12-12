import type { ProviderStreams } from "../types.ts";
import type { AnthropicMessagesSettings } from "./anthropic-messages.ts";
import { lazyApi } from "./lazy.ts";

// Keep the shared loader deferred so importing this adapter does not load the SDK.
const loadAnthropicMessages = () => import("./anthropic-messages.ts");

/** The Anthropic Messages API, loaded on its first request; `settings` apply to every request. */
export const anthropicMessagesApi = (settings?: AnthropicMessagesSettings): ProviderStreams => {
	if (settings === undefined) return lazyApi(loadAnthropicMessages);
	let streams: ProviderStreams | undefined;
	return lazyApi(async () => {
		streams ??= (await loadAnthropicMessages()).anthropicMessagesStreams(settings);
		return streams;
	});
};
