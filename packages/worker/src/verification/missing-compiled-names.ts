// Beta 1213 round 2: a Java or Kotlin task that adds a method and its test read 0 proven, because on the original code the new test does not COMPILE ("cannot find symbol ... method isPalindrome", "Unresolved reference: isAnagram")
// and those compilers' messages were not read as "the code the change added is missing" (see missing-new-code.ts). The messages below are the compilers' own shapes, one capture each, each anchored to the start of its line or to the
// compiler's own error marker so that a word in the middle of some other text never reads as a missing name. A missing name still counts only when the change added it and the original code did not have it.

/** The messages that say a function, method, variable or type is missing, for javac, kotlinc, C#, rustc, swiftc and scalac. */
export const COMPILED_MISSING_NAME: readonly RegExp[] = [
  // javac, plain, Gradle and Maven (`[ERROR]   symbol:   method isPalindrome(java.lang.String)`): the detail line under "cannot find symbol".
  /^\s*(?:\[ERROR\]\s+)?symbol:\s+(?:method|variable|class|interface|enum)\s+([A-Za-z_$][\w$]*)/gu,
  // kotlinc 1.x `e: /w/FooTest.kt: (12, 9): Unresolved reference: isAnagram`, 2.x `e: file:///w/FooTest.kt:12:9 Unresolved reference 'isAnagram'.`
  /^e: .*\bUnresolved reference(?::\s+|\s+')([A-Za-z_]\w*)/gu,
  // C#: CS0103 (a name), CS0117 and CS1061 (a member). `/w/FooTests.cs(12,20): error CS0103: The name 'Reverse' does not exist in the current context [/w/Foo.csproj]`
  /\berror CS0103: The name '([A-Za-z_]\w*)' does not exist in the current context/gu,
  /\berror CS(?:0117|1061): '[^']+' does not contain a definition for '([A-Za-z_]\w*)'/gu,
  // rustc E0425 (a function, value or macro) and E0599 (a method or associated function).
  /\berror\[E0425\]: cannot find (?:function|value|macro) `([A-Za-z_]\w*)`/gu,
  /\berror\[E0599\]: no (?:method|function or associated item|associated item|variant or associated item) named `([A-Za-z_]\w*)` found/gu,
  // rustc E0432, the last segment of one import (E2E 1215b X3: a new `tests/truncate.rs` that does `use fx_rust_small::truncate;` on the old code: "unresolved import `fx_rust_small::truncate`"). Only a path of two or more
  // segments: rustc names the first segment it cannot resolve, so a lone one (`unresolved import \`rand\``) is a missing crate, a dependency and never code the change wrote; that line then reads as another compile error.
  /\berror\[E0432\]: unresolved import `(?:[A-Za-z_]\w*::)+([A-Za-z_]\w*)`/gu,
  // swiftc `/w/Tests/FooTests.swift:5:9: error: cannot find 'reverseWords' in scope`, `error: value of type 'String' has no member 'isPalindrome'`
  /\.swift:\d+:\d+: error: cannot find '([A-Za-z_]\w*)' in scope/gu,
  /\.swift:\d+:\d+: error: (?:value of type|type) '[^']+' has no member '([A-Za-z_]\w*)'/gu,
  // scalac (sbt, Gradle, standalone) `[error] /w/FooSpec.scala:10:5: not found: value reverse`, `value reverse is not a member of String`
  /\.scala:\d+(?::\d+)?: (?:error: )?not found: (?:value|type|object) ([A-Za-z_]\w*)/gu,
  /\.scala:\d+(?::\d+)?: (?:error: )?value ([A-Za-z_]\w*) is not a member of /gu,
];

/** A line of a compiler that says some OTHER compile error happened (a name is not what is wrong): beside a missing name it makes the failure not the change's missing code. */
export const COMPILED_UNRELATED = new RegExp([
  String.raw`^e: `, // kotlinc: every `e:` line that is not an unresolved reference (those name their reference and are never asked here)
  String.raw`\.java:(?:\d+: error:|\[\d+,\d+\]) (?:'[^']*' expected|illegal start of|not a statement|reached end of file|class, interface, enum, or record expected|package [\w.]+ does not exist)`,
  String.raw`\.swift:\d+:\d+: error: `,
  String.raw`\.cs\(\d+,\d+\): error CS\d+`,
  String.raw`\[error\][^\n]*\.scala:\d+|\.scala:\d+(?::\d+)?: error: `,
].join("|"), "u");

/** Test files the shared rule (`isTestPath`) does not know: `FooTest.java`, `FooTests.cs`, `FooSpec.scala`, `FooTests.kt` and anything under a `Tests`, `androidTest` or `src/test` tree. Their words are never code the change wrote. */
export const COMPILED_TEST_PATH = /(?:Tests?|Spec|IT)\.(?:java|kts?|cs|swift|scala)$|(?:^|\/)(?:Tests|androidTest|IntegrationTests?|UnitTests?)\//u;
