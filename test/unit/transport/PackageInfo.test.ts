import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findPackageVersion, packageVersion } from '../../../nodes/Bailey/transport/PackageInfo';

const own = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));

it('reports the version of this package from the source tree', () => {
	expect(packageVersion).toBe(own.version);
});

it('finds the package root from the installed dist layout and skips unrelated package.json files', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bailey-pkg-'));
	const pkg = path.join(root, 'node_modules', own.name);
	const transport = path.join(pkg, 'dist', 'nodes', 'Bailey', 'transport');
	fs.mkdirSync(transport, { recursive: true });
	fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: own.name, version: '9.8.7' }));
	fs.writeFileSync(path.join(pkg, 'dist', 'package.json'), JSON.stringify({ name: 'something-else', version: '0.0.1' }));
	expect(findPackageVersion(transport)).toBe('9.8.7');
	fs.rmSync(root, { recursive: true, force: true });
});

it('returns null instead of throwing when the package root cannot be found', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bailey-nopkg-'));
	expect(findPackageVersion(root)).toBeNull();
	fs.rmSync(root, { recursive: true, force: true });
});
