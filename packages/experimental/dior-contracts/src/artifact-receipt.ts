/**
 * Fail-closed validation for {@link ArtifactReceipt} (AC-012). A receipt binds
 * one produced file to the node and attempt that produced it, the inputs it
 * derived from, and the exact bytes observed, so a consumer never has to trust
 * a producer's own claim about what it wrote.
 */

import { DiorContractError } from './error.ts'
import { DiorAttemptId, DiorNodeId } from './ids.ts'
import { MAX_ID_LENGTH } from './graph-spec.ts'
import { boundedArray, boundedText, hex64Digest, isRecord, nonNegativeInt, relativePathNoEscape, strictKeys } from './parse-helpers.ts'
import type { ArtifactReceipt } from './types.ts'

/** Maximum accepted `inputLineage` entry count in one receipt. */
export const MAX_INPUT_LINEAGE = 256
/** Maximum accepted length for one `inputLineage` entry. */
export const MAX_LINEAGE_ENTRY_LENGTH = 512
/** Maximum accepted length for a receipt's `relativePath`. */
export const MAX_PATH_LENGTH = 1_024
/** Maximum accepted artifact byte size (64 MiB). */
export const MAX_ARTIFACT_SIZE = 67_108_864

/**
 * Validate one artifact receipt at a JSON boundary. Fails closed on unknown
 * fields, an absolute or `..`-escaping path, an over-limit size or lineage,
 * and any digest that is not a 64-character lower-case hex SHA-256.
 * @param value - unknown receipt input.
 * @returns normalized, detached {@link ArtifactReceipt}.
 * @throws DiorContractError on any rejected field.
 */
export function parseArtifactReceipt(value: unknown): ArtifactReceipt {
  if (!isRecord(value)) throw new DiorContractError('ArtifactReceipt must be a record', 'DIOR_CONTRACT_INVALID_INPUT')
  strictKeys(value, ['producerNodeId', 'producerAttemptId', 'inputLineage', 'relativePath', 'size', 'sha256'], 'ArtifactReceipt')
  const rawLineage = boundedArray(value['inputLineage'], 'ArtifactReceipt inputLineage', MAX_INPUT_LINEAGE, 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED')
  return {
    producerNodeId: DiorNodeId(boundedText(value['producerNodeId'], 'ArtifactReceipt producerNodeId', MAX_ID_LENGTH)),
    producerAttemptId: DiorAttemptId(boundedText(value['producerAttemptId'], 'ArtifactReceipt producerAttemptId', MAX_ID_LENGTH)),
    inputLineage: rawLineage.map((entry, index) =>
      boundedText(entry, `ArtifactReceipt inputLineage[${index}]`, MAX_LINEAGE_ENTRY_LENGTH)),
    relativePath: relativePathNoEscape(value['relativePath'], 'ArtifactReceipt relativePath', MAX_PATH_LENGTH),
    size: nonNegativeInt(value['size'], 'ArtifactReceipt size', MAX_ARTIFACT_SIZE, 'DIOR_CONTRACT_GRAPH_LIMIT_EXCEEDED'),
    sha256: hex64Digest(value['sha256'], 'ArtifactReceipt sha256'),
  }
}
