import * as fs from 'fs';
import * as path from 'path';

const PACKAGE_NAME = '@hugoalves-dev/n8n-nodes-bailey';

// The compiled code sits at a different depth than the source (dist/ vs. the repository root),
// so walk up to this package's own package.json instead of hard-coding a relative path.
export function findPackageVersion(startDir: string): string | null {
	let dir = startDir;
	for (let depth = 0; depth < 8; depth++) {
		try {
			const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
			if (manifest?.name === PACKAGE_NAME && typeof manifest.version === 'string') return manifest.version;
		} catch {
			// No readable package.json here; keep walking up.
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

export const packageVersion = findPackageVersion(__dirname);
