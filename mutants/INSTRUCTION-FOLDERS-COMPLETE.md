# INSTRUCTION-FOLDERS-COMPLETE: mutant evidence

Follow-up to PR 2006 (`packages/broker/src/core/merge/change-tier-read.ts`). Three fail-open gaps in the head read of instruction files: the folder list had drifted from `isInstructionPath`, a host with no `pathKind` skipped the folders, and a bare mention of a changed document ("see the README") named nothing.

Each mutant below was applied singly to the production file, `tests/unit/instruction-folders-complete-1208.test.ts` was run (`--maxWorkers=4`, Node 22.23.2), and the file was restored byte for byte (compared with `cmp`) before the next one.

| Mutant / production location | Mutation | Result |
|---|---|---|
| M1 - change-tier-read.ts `INSTRUCTION_FOLDERS` | Use only the first 17 folders of `INSTRUCTION_FOLDER_PATHS` (the old hand-kept length). | killed: 2 failed (a file in any listed folder naming README.md; a listed folder that cannot be listed whole) |
| M2 - change-tier-read.ts `instructionFolderFiles` | Remove `if (target.host.pathKind === undefined) return { files, whole: false };`. | killed: 2 failed (no pathKind, with and without an instruction folder) |
| M3 - change-tier-read.ts `docStemOf` | Minimum stem length 4 changed to 1. | killed: 1 failed (a name that is too short or an ordinary word) |
| M4 - change-tier-read.ts `namedPathsOf` | Remove the `words.has(docStemOf(path) ?? "")` match. | killed: 4 failed |
| M5 - change-tier-read.ts `readHeadFacts` | Drop `stemsKey` from the memo key of the instruction-file read. | killed: 1 failed (what one read found is not reused for a different set of changed documents) |
| M6 - change-tier-read.ts `docWordsOf` | Remove `.toLowerCase()` (case-sensitive match). | killed: 3 failed |
| M7 - change-tier-read.ts `docStemOf` | Remove the `COMMON_DOC_STEMS` check. | killed: 1 failed |
| M8 - sensitive-list.ts `INSTRUCTION_GITHUB_FOLDERS` | Remove `.github/prompts` from the list (so also from `isInstructionPath`). | killed: 1 failed (the folders the reviewer named are in the list) |
| M9 - change-tier-read.ts `docStemOf` | Remove the `fileTypeOf(path) !== "prose"` check (a code file's name counts). | killed: 1 failed |
| M10 - change-tier-read.ts `readHeadFacts` | Remove `if (!inFolders.whole) importsKnown = false;`. | killed: 4 failed |
