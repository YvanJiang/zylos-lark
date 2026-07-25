import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_DIR = path.resolve(TEST_DIR, '..');

function resolvePublicContractsDirectory() {
  const configuredDirectory = process.env.ZYLOS_CORE_PUBLIC_CONTRACTS_DIR;
  const configuredIndex = process.env.ZYLOS_CORE_PUBLIC_CONTRACTS;
  const candidates = [
    configuredDirectory,
    configuredIndex ? path.dirname(configuredIndex) : null,
    path.resolve(REPOSITORY_DIR, '../zylos-core-integration/contracts/public'),
    path.resolve(REPOSITORY_DIR, '../zylos-core/contracts/public'),
  ].filter(Boolean);
  const match = candidates.find((candidate) => fs.existsSync(path.join(candidate, 'index.js')));
  if (!match) {
    throw new Error(
      'Core public contracts were not found. Set ZYLOS_CORE_PUBLIC_CONTRACTS_DIR to contracts/public.',
    );
  }
  return match;
}

export const CORE_PUBLIC_CONTRACTS_DIR = resolvePublicContractsDirectory();

export async function importCorePublicContracts() {
  return import(pathToFileURL(path.join(CORE_PUBLIC_CONTRACTS_DIR, 'index.js')).href);
}
