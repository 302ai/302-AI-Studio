/**
 * Split streamed text into human-friendly chunks for the "smooth stream"
 * simulation used by the speed setting.
 */
export function smartChunking(buffer: string): string {
	// Whitespace
	const whitespaceMatch = buffer.match(/^\s+/);
	if (whitespaceMatch) {
		return whitespaceMatch[0];
	}

	// Chinese characters
	const chineseMatch = buffer.match(/^[一-鿿]/);
	if (chineseMatch) {
		return chineseMatch[0];
	}

	// English words
	const wordMatch = buffer.match(/^[a-zA-Z]+\d*/);
	if (wordMatch) {
		return wordMatch[0];
	}

	// Numbers
	const numberMatch = buffer.match(/^\d+/);
	if (numberMatch) {
		return numberMatch[0];
	}

	// Punctuation / fallback
	return buffer[0];
}

export function getDelayForSpeed(speed: "slow" | "normal" | "fast"): number {
	switch (speed) {
		case "slow":
			return 150;
		case "normal":
			return 50;
		case "fast":
			return 20;
		default:
			return 50;
	}
}
