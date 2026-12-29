import fs = require("fs");
import path = require("path");

const marketplaceAudience = "marketplace.visualstudio.com";
export const marketplaceUrl = `https://${marketplaceAudience}`;

function maskInGitHubActions(secret: string): void {
	if (process.env.GITHUB_ACTIONS === "true") {
		process.stdout.write(`::add-mask::${secret}\n`);
	}
}

function getTfxUserAgent(): string {
	for (const candidate of [
		path.resolve(__dirname, "../../../package.json"),
		path.resolve(__dirname, "../../../../package.json"),
		path.resolve(process.cwd(), "package.json"),
	]) {
		try {
			const packageJson = JSON.parse(fs.readFileSync(candidate, "utf8"));
			if (typeof packageJson.version === "string") {
				return `tfx-cli/${packageJson.version}`;
			}
		} catch {
			// Try the next supported source layout.
		}
	}
	return "tfx-cli";
}

export async function getMarketplaceOidcCredential(publisherName: string): Promise<string> {
	const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
	const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
	const missing = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]
		.filter(name => !process.env[name]);
	if (missing.length) {
		const hint = process.env.GITHUB_ACTIONS === "true"
			? "Grant the publish job 'id-token: write' permission."
			: "--auth-type github-oidc only works inside a GitHub Actions job.";
		throw new Error(`GitHub Actions OIDC credentials are unavailable (missing ${missing.join(" and ")}). ${hint}`);
	}

	let url: URL;
	try {
		url = new URL(requestUrl);
	} catch {
		throw new Error("GitHub Actions provided an invalid ACTIONS_ID_TOKEN_REQUEST_URL.");
	}
	if (url.protocol !== "https:" || url.username || url.password) {
		throw new Error("GitHub Actions must provide an HTTPS OIDC request URL without credentials.");
	}
	url.searchParams.set("audience", marketplaceAudience);

	const userAgent = getTfxUserAgent();

	const idToken = await requestTokenField(url.href, "GitHub Actions ID token request", "value", {
		headers: {
			Authorization: `Bearer ${requestToken}`,
			"User-Agent": userAgent,
		},
	});
	maskInGitHubActions(idToken);

	return requestTokenField(
		`${marketplaceUrl}/_apis/gallery/token?api-version=7.2-preview.1`,
		"Marketplace OIDC token exchange (check the publisher's Trusted Publishing policy)",
		"credential",
		{
			method: "POST",
			headers: {
				Authorization: `FederatedToken ${idToken}`,
				"Content-Type": "application/json",
				"User-Agent": userAgent,
			},
			body: JSON.stringify({ publisherName }),
		},
		[idToken],
	);
}

async function requestTokenField(
	url: string,
	operation: string,
	field: string,
	init: RequestInit,
	secretsToRedact: string[] = [],
): Promise<string> {
	let response: Response;
	try {
		response = await fetch(url, {
			...init,
			headers: { Accept: "application/json", ...init.headers },
			redirect: "error",
			signal: AbortSignal.timeout(30000),
		});
	} catch {
		throw new Error(`${operation} failed to connect or complete.`);
	}
	if (!response.ok) {
		let message: string = null;
		try {
			const body = await response.json() as Record<string, unknown>;
			const responseSecrets = [body.credential, body.value]
				.filter((secret): secret is string => typeof secret === "string" && secret.length > 0);
			responseSecrets.forEach(maskInGitHubActions);
			if (typeof body.message === "string" && body.message.trim()) {
				message = [...secretsToRedact, ...responseSecrets]
					.filter(secret => secret.length > 0)
					.reduce((safeMessage, secret) => safeMessage.split(secret).join("[REDACTED]"), body.message.trim())
					.slice(0, 300);
			}
		} catch {
			// Non-JSON exchange errors must not leak response content.
		}

		const status = response.status;
		if (operation.startsWith("Marketplace OIDC")) {
			let hint: string;
			if (status === 404) {
				hint = "Check that the publisher ID is the publisher's ID, not its display name.";
			} else if (status >= 400 && status < 500) {
				hint = "The Trusted Publishing policy must match the exact repository owner, repository name, workflow file, and environment.";
				if (process.env.GITHUB_WORKFLOW_REF) {
					hint += ` GITHUB_WORKFLOW_REF: ${process.env.GITHUB_WORKFLOW_REF}.`;
				}
				hint += " A policy for a private repository must be used within 48 hours of creation to activate.";
			}
			const detail = message ? ` ${message}` : "";
			throw new Error(`${operation} failed (HTTP ${status}).${detail}${hint ? ` ${hint}` : ""}`);
		}
		throw new Error(`${operation} failed (HTTP ${status}).`);
	}

	let result: Record<string, unknown>;
	try {
		result = await response.json();
	} catch {
		throw new Error(`${operation} returned invalid JSON.`);
	}
	const token = result?.[field];
	if (typeof token !== "string" || !token.trim()) {
		throw new Error(`${operation} returned no usable ${field === "credential" ? "session credential" : "ID token"}.`);
	}
	if (field === "credential") {
		maskInGitHubActions(token);
	}
	return token;
}
