// Copyright 2026 Ix Infrastructure Inc.

import * as nodePath from 'node:path';
import * as crypto from 'node:crypto';
import { createRequire } from 'node:module';
// @ts-ignore — tree-sitter has no bundled types
import Parser from 'tree-sitter';
import type { EdgePredicate, NodeKind } from './schema.js';
// A grammar is imported by the explicit path to its binding ONLY when Node
// would otherwise emit DEP0151 for it. That is a narrower set than it looks.
//
// DEP0151 fires when an **ESM** resolution lands on a `"main"` with no filename
// or extension. It is gated on the resolved format: a CommonJS package with
// `"main": "bindings/node"` never warns, however it is imported. Almost every
// grammar here is CJS, so almost none of them warn — measured per package in a
// fresh process on Node 26:
//
//   tree-sitter-c-sharp                     required  type=module    -> 1
//   tree-sitter-powershell                  required  type=module    -> 1  (*)
//   @tree-sitter-grammars/tree-sitter-lua   optional  type=module    -> 1
//   tree-sitter-css                         optional  type=module    -> 1
//   every remaining required grammar        required  type=commonjs  -> 0
//   every remaining optional grammar        optional  type=commonjs  -> 0
//   tree-sitter-sas                         optional  type=module    -> 0
//                                             (full-filename main + "exports")
//
// (*) INFERRED, not measured: nobody has run Node against the BARE specifier
// `tree-sitter-powershell` and watched for the warning. Its row comes from the
// import comment below, which describes the package's shape. That is the
// durable reason, and it does not expire when the package is installed -- CI
// installs it and proves the subpath `bindings/node/index.js` resolves, which
// is a different thing from proving the bare specifier warns. (It was also
// missing from the working copy this was written in, which is how the gap was
// noticed, but do not read the marker as being about that: a clean `npm ci`
// has it, since it is a plain `dependencies` entry in `package-lock.json`.)
// Re-measure before relying on it, and do not clear the marker just because
// the package is present. An unverifiable row in this table is what went
// stale in #595 and cost Ix#650 sixteen review rounds.
//
// The rows above are deliberately not counted. What decides a warning is the
// per-package shape, which is what this table is for; the required/optional
// totals are arithmetic over `package.json` and belong to
// `docs/parse-pool-teardown.md`. Restating them here is how the previous
// version went stale -- #595 added a required grammar and the count under it
// silently stopped being true.
//
// So the rule is `"type": "module"` + a directory `"main"` + no `"exports"`,
// which today means c-sharp (static, below) plus powershell, css and lua
// (dynamic, through tryImportGrammar further down). The parse pool loads this
// module once per worker and every worker shares the parent's stderr, so each
// warning arrives once per worker and shreds the `ix map` progress bar.
//
// powershell was added in Ix#595 and this table was not updated: it said "12
// required grammars" and named the shape as "exactly c-sharp, plus css and
// lua", while the comment on the powershell import ~90 lines below has always
// said it is "the same shape". The table was wrong on both counts, and Ix#650
// -- a change about these files disagreeing on counts -- is where it showed.
//
// Do NOT pre-emptively convert the CJS grammars "for consistency". A subpath
// import is a dependency on a package's internal layout, and it fails *hard* —
// a static import that cannot resolve takes down this whole module, every
// language with it. tree-sitter-sas is already the counterexample: it ships
// `"exports": { ".": "./bindings/node/index.js" }`, so its bare specifier is
// fine and `tree-sitter-sas/bindings/node/index.js` throws
// ERR_PACKAGE_PATH_NOT_EXPORTED. That is the direction these packages are
// migrating, so the explicit form is the exception to justify, not the default.
//
// `tree-sitter` itself needs nothing — its main is a real filename.
// @ts-ignore
import JavaScript from 'tree-sitter-javascript';
// @ts-ignore
import TypeScript from 'tree-sitter-typescript';
// @ts-ignore
import Python from 'tree-sitter-python';
// @ts-ignore
import Java from 'tree-sitter-java';
// @ts-ignore
import C from 'tree-sitter-c';
// @ts-ignore
import CPP from 'tree-sitter-cpp';
// tree-sitter-c-sharp is `"type": "module"` with a directory `"main"` and no
// `"exports"`, so it needs the explicit file path. NOT the only required
// grammar in that shape — tree-sitter-powershell is too, further down; the
// table at the top of this file lists them. Saying "the only one" here is what
// went stale when #595 added powershell.
// @ts-ignore
import CSharp from 'tree-sitter-c-sharp/bindings/node/index.js';
// @ts-ignore
import Go from 'tree-sitter-go';
// @ts-ignore
import Rust from 'tree-sitter-rust';
// @ts-ignore
import Ruby from 'tree-sitter-ruby';
// @ts-ignore
import PHP from 'tree-sitter-php';
// @ts-ignore
import Scala from 'tree-sitter-scala';
const _require = createRequire(import.meta.url);
/**
 * Every grammar loaded through the quiet helpers below, by language: the
 * package it came from and, when it did not load, why. `grammarStatus()` reads
 * it. Keeping the reason here is what lets `ix map` and `ix doctor` name a
 * missing grammar instead of only counting its files as unparsed (#967).
 * Recording costs nothing per parse worker; printing is left to the caller.
 */
const QUIET_GRAMMARS = new Map<SupportedLanguages, { pkg: string; reason?: string }>();
/** One line of a load error: the message, never a stack. */
function grammarLoadReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n')[0].trim() || 'unknown error';
}
function tryLoadGrammar(language: SupportedLanguages, pkg: string): any {
  QUIET_GRAMMARS.set(language, { pkg });
  try {
    return _require(pkg);
  } catch (err) {
    QUIET_GRAMMARS.set(language, { pkg, reason: grammarLoadReason(err) });
    return null;
  }
}
// Async sibling of tryLoadGrammar for grammars that publish ESM bindings with
// top-level await (they can't go through CJS require). Returns null silently
// when the optional grammar can't load on this platform — same contract as
// tryLoadGrammar. An unavailable optional grammar (e.g. no native prebuild for
// this OS/arch) is expected and must not be logged per parse worker; the
// reason is kept for grammarStatus() instead.
async function tryImportGrammar(language: SupportedLanguages, pkg: string): Promise<any> {
  QUIET_GRAMMARS.set(language, { pkg });
  try {
    const mod: any = await import(pkg);
    return mod?.default ?? mod;
  } catch (err) {
    QUIET_GRAMMARS.set(language, { pkg, reason: grammarLoadReason(err) });
    return null;
  }
}
const Kotlin = tryLoadGrammar(SupportedLanguages.Kotlin, 'tree-sitter-kotlin');
const Swift  = tryLoadGrammar(SupportedLanguages.Swift, 'tree-sitter-swift');
const R = tryLoadGrammar(SupportedLanguages.R, '@davisvaughan/tree-sitter-r');
const Elixir = tryLoadGrammar(SupportedLanguages.Elixir, 'tree-sitter-elixir');
const Make = tryLoadGrammar(SupportedLanguages.Makefile, 'tree-sitter-make');
const Bash = tryLoadGrammar(SupportedLanguages.Bash, 'tree-sitter-bash');
const Haskell = tryLoadGrammar(SupportedLanguages.Haskell, 'tree-sitter-haskell');
const Zig = tryLoadGrammar(SupportedLanguages.Zig, '@tree-sitter-grammars/tree-sitter-zig');
const Html = tryLoadGrammar(SupportedLanguages.HTML, 'tree-sitter-html');
// tree-sitter-xml exports { xml, dtd }; we use the xml sub-grammar.
const XmlPkg = tryLoadGrammar(SupportedLanguages.XML, '@tree-sitter-grammars/tree-sitter-xml');
const Xml = XmlPkg?.xml ?? null;
const HclPkg = tryLoadGrammar(SupportedLanguages.HCL, '@tree-sitter-grammars/tree-sitter-hcl');
const Hcl = HclPkg?.default ?? HclPkg;
// SAS / Lua / CSS publish ESM bindings with top-level await, so they load via
// import() through the quiet helper above. A grammar that can't load on this
// platform (e.g. tree-sitter-sas has no win32 prebuild) is simply absent; its
// files go unparsed, exactly as with any unavailable CJS grammar.
//
// These three are genuine ESM imports, so the DEP0151 rule described at the top
// of this file applies to them exactly as it does to the static ones — being
// optional and going through a helper does not exempt them.
//
// tree-sitter-sas stays bare: its `main` is already a full filename and it
// declares `"exports"`, so it never warns and a subpath import of it throws
// ERR_PACKAGE_PATH_NOT_EXPORTED.
const SAS = await tryImportGrammar(SupportedLanguages.SAS, 'tree-sitter-sas');
// Lua and CSS are both `"type": "module"` with a directory `"main"` and no
// `"exports"`, so the bare specifier makes Node fall back to directory-index
// lookup and warn — once per parse worker, onto the same stderr the `ix map`
// progress bar draws on. Pointing straight at the file skips that resolution.
const Lua = await tryImportGrammar(SupportedLanguages.Lua, '@tree-sitter-grammars/tree-sitter-lua/bindings/node/index.js');
const Css = await tryImportGrammar(SupportedLanguages.CSS, 'tree-sitter-css/bindings/node/index.js');
// tree-sitter-powershell is the same shape: ESM bindings with top-level await,
// a directory `main` and no `"exports"`, so it needs the async helper and the
// explicit file path for the same two reasons Lua and CSS do.
const PowerShell = await tryImportGrammar(SupportedLanguages.PowerShell, 'tree-sitter-powershell/bindings/node/index.js');

import { SupportedLanguages, languageFromPath } from './languages.js';
import { LANGUAGE_QUERIES } from './queries.js';
import { classifyFileRole } from './role-classifier.js';
import { readConditionalCode, type ConditionalReading, type SkippedBranch } from './csharp-conditional.js';
import type { RoleClassification } from './role-classifier.js';
import { callReceiver, collectReceiverFacts } from './receiver-types.js';
import { summarySignature, type FileSummary } from './symbol-index.js';
import { javaMayInherit, selectJavaOverloads, type CallShape, type JavaInherit } from './java-overloads.js';
export type { CallShape } from './java-overloads.js';
export type { FileSummary } from './symbol-index.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ParsedEntity {
  name: string;
  /** One of `NODE_KINDS` (schema.ts): "class", "function", "method", etc. */
  kind: NodeKind;
  lineStart: number;
  lineEnd: number;
  language: string;
  /** Direct enclosing class/interface/trait, if any (undefined for file-level entities). */
  container?: string;
  /**
   * Package or namespace name for languages that group entities. Used by
   * downstream resolution to distinguish identically named declarations and
   * index entities under their fully-qualified path.
   */
  packageScope?: string;
  /**
   * Node identity only, read by the patch builder alone: the key this entity's
   * node id is folded from when it is not `Container.name`. Set on a Java
   * overload after the first (`Container.name(T1,T2)`, see
   * `javaErasedSignature`), so each overload is its own node. Resolution never
   * reads it: every overload keeps the one qualified key `Container.name`.
   */
  identityKey?: string;
  /**
   * The erased parameter list of a Java overload (`String,int`, `` for none),
   * written to its node as `overload_signature`. Set on every overload after
   * the first, and on the first method once the file has a later one; a method
   * that is not overloaded has none.
   */
  overloadSignature?: string;
}

/** A semantic code span extracted from the AST. The primary LLM retrieval unit. */
export interface ParsedChunk {
  /** Semantic name of the chunk (function/class/trait name), or null for file_body. */
  name: string | null;
  /** Chunk kind: "function" | "method" | "class" | "interface" | "trait" | "module_block" | "file_body" */
  chunkKind: string;
  lineStart: number;
  lineEnd: number;
  startByte: number;
  endByte: number;
  /** SHA-256 of the chunk source text for change detection and stable identity. */
  contentHash: string;
  language: string;
  /** Name of the directly enclosing class/trait/interface, if any. */
  container?: string;
  /** The `identityKey` of the entity this chunk defines, when it has one. */
  identityKey?: string;
}

export interface ParsedRelationship {
  srcName: string;
  dstName: string;
  predicate: EdgePredicate;  // "CONTAINS" | "CALLS" | "IMPORTS" | "EXTENDS" | "REFERENCES"
  /**
   * Node identity only: the `identityKey` of the entity at that end, when it
   * has one (see ParsedEntity.identityKey).
   * `srcIdentityKey` is on what a Java overload after the first calls or
   * references; `dstIdentityKey` on the CONTAINS relationship to it. Resolution
   * looks names up by `srcName` / `dstName`, never by these; it reads
   * `srcIdentityKey` only to keep apart callers that share `srcName`.
   */
  srcIdentityKey?: string;
  dstIdentityKey?: string;
  /**
   * Java CALLS only: each distinct way the call sites folded into this
   * relationship pass arguments. Once the name has resolved to a method with
   * overloads, these pick which of them the edge goes to (#1139). Absent in a
   * parse result from before it existed, and then the first overload is the
   * target, as it was.
   */
  callShapes?: CallShape[];
  // For path-based IMPORTS only: the unwrapped raw import specifier exactly as
  // written (e.g. "./core", "../util/x", "@nestjs/core", "alpha"), BEFORE it is
  // flattened to a bare stem. The multi-repo dependency gate needs this to tell a
  // relative intra-repo import (./core) apart from a package import (@nestjs/core)
  // that happens to flatten to the same stem ("core"). Absent on non-import rels
  // and on dotted/symbol imports where dstName is already the full identifier.
  importRaw?: string;
  /** PHP namespace import category. Absent for all other languages. */
  importKind?: 'type' | 'function' | 'const';
  /**
   * PHP files with several namespace blocks: the lower-cased namespace that
   * contains this import. The empty string is the global namespace. Absent on
   * every other import, which applies to the whole file.
   */
  importScope?: string;
  /**
   * PHP aliases need binding metadata before exact FQCN resolution is safe.
   * Python `import a.b as m`: the module resolves by full path only, never by
   * the stem fallback (`import torch.nn as nn` must not bind a local nn.py).
   */
  importAliased?: boolean;
  /**
   * PHP aliased `use` clauses only (`use A\\B as C;`, `use A\\{B as C};`): the
   * name the clause binds in the file (`C`). Short names resolve through it,
   * not through the last segment of the FQCN, which the clause does not bind.
   * Absent on un-aliased clauses (they bind that last segment).
   */
  importLocal?: string;
  /** PHP call shape used to distinguish constructors from same-named functions. */
  phpCallKind?: 'constructor' | 'function' | 'member' | 'static';
  /**
   * JS/TS only: whether this identifier use is lexically bound to its matching
   * import. False means a parameter or local declaration shadows that import.
   * Undefined preserves compatibility with hand-built/older parse results.
   */
  importBinding?: boolean;
  /**
   * CALLS only (JS/TS, Python, Rust, PHP): true when every call site folded
   * into this relationship calls a plain identifier (`foo()`, `new Foo()` in
   * JS/TS), never a member (`obj.foo()`, `self.foo()`, `$this->foo()`). In
   * these languages a plain identifier is resolved by lexical scope, so it can
   * only denote a module-scope declaration — never a class member in another
   * file. (Not set for Java, C#, Kotlin, Scala, C++, Ruby..., where a bare call
   * can be an implicit-`this` method.) Absent means "at least one
   * member-shaped use, or unknown".
   */
  bareCall?: true;
  /**
   * CALLS only (JS/TS, Python, Rust, PHP): every call site folded into this
   * relationship is a member call that cannot denote a module-level function:
   * `x.m()` in Rust, `$x->m()` / `X::m()` in PHP, and in JS/TS and Python a
   * receiver that `this` / `self` / `super`, a parameter or a local of an
   * enclosing function names (`conn.validate()`, `self.close()`). Also set
   * when such member calls share the relationship with calls to a parameter
   * or local (`validate(); conn.validate()`, both parameters): those reach
   * nothing. It resolves
   * to a method of that name (FileParseResult.bareMembers counts too) or to
   * nothing. Absent when some site's receiver may be a module-scope name
   * (`api.validate()` on a module-level object, `ns.f()` on a namespace
   * import, `window.f()`, or a local or parameter that may hold one: `const m
   * = ns`, `o.impl ?? ns`, `mod = ns`, `mod: typeof ns`, a loop over modules,
   * `importlib.import_module(...)`), or unknown (#1020). Also absent when the
   * file assigns a reference that is not a local to a property of that name
   * (`self.validate = validate`, `{ validate }`, a class-body `validate =
   * staticmethod(validate)` or class field): the call may go through it.
   */
  memberCall?: true;
  /**
   * CALLS only (JS/TS, Python): every call site folded into this relationship
   * calls a plain name that a parameter or local variable of an enclosing
   * function binds (`def use(validate): validate()`), so it names that local,
   * never a module-level declaration or an import, and resolves to nothing.
   * A local initialised with a function (`const helper = () => 1`) does not
   * count: the parser extracts it as an entity of its own (#1020).
   */
  localCallee?: true;
  /**
   * CALLS only: the callee was rewritten from `super.m()` / `super().m()` to
   * `<Base>.m`. The base may come from an outside package, so the call resolves
   * only through the caller's own file or the files it imports, never through
   * the global qualifier fallback, where a same-named in-repo class would match.
   */
  superCall?: true;
  /**
   * JS/TS IMPORTS only: `'helper'` marks a module path that was not written in
   * an import statement but passed as a string literal to an import helper
   * (`importModule(resolveModule("../../pkg/dist/x.js"))`). It is inferred, so
   * it becomes an edge only when it resolves to exactly one tracked file.
   */
  importVia?: 'helper';
  /**
   * Lexically inferred receiver. An exact member resolves at tier `type`;
   * otherwise the relationship resolves by its name, as without inference.
   */
  receiverType?: string;
  receiverFactory?: string;
  /**
   * Java: methods called in turn on `receiverType` before this call
   * (`a.getB().m()`); each one's declared return type is the next receiver.
   */
  receiverChain?: string[];
  /**
   * Set on a typed relationship that only exists for its receiver: a typed
   * CALLS (the call also has its own, unchanged relationship), or the Java
   * REFERENCES from a static call's caller to the class it names
   * (`Gate.matches()`). Without an exact target (the member, or the one class
   * in scope) it resolves to nothing: no edge, no claim, no unresolved-call entry.
   */
  receiverOnly?: true;
}

/**
 * A single named/default import binding: the in-file local name
 * mapped to the PUBLIC symbol it refers to in the source package. `imported` is
 * the public export name ("default" for a default import). Lets a consumer's
 * call to the LOCAL name (e.g. `fmt()` from `import { format as fmt }`) be
 * resolved back to the provider's public symbol for cross-repo stitching.
 */
export interface ImportBinding {
  pkg: string;       // raw import specifier, e.g. "libcore", "@scope/pkg", "./local"
  local: string;     // in-file binding name (the call site uses this)
  imported: string;  // public symbol in the source package ("default" for default import)
}

/**
 * A provider-side public export whose public name differs from the local entity
 * name: `export default function debug` → { local: "debug", public: "default" };
 * `export { impl as format }` → { local: "impl", public: "format" }. Lets the
 * provider advertise the symbol by the name consumers actually import.
 * A renaming re-export, `export { impl as format } from './impl'`, also carries
 * the module it names: `local` is then that module's export, not an entity here.
 */
export interface ExportPublicName {
  local: string;   // local entity name in the provider file
  public: string;  // name consumers import it by ("default" for default export)
  source?: string; // module specifier of a re-export (`... from './impl'`)
}

export interface FileParseResult {
  filePath: string;
  language: SupportedLanguages;
  entities: ParsedEntity[];
  chunks: ParsedChunk[];
  relationships: ParsedRelationship[];
  importAliases?: Record<string, string>;
  /** Named/default import bindings (local → public symbol). */
  importBindings?: ImportBinding[];
  /** JS/TS provider-side aliased/default public export names. */
  exportPublicNames?: ExportPublicName[];
  /**
   * PHP only: how many namespaces the file declares, braced or not. Consumers
   * that key an index per FILE need this to detect the multi-namespace files
   * where a per-file index would be wrong (a `use` is scoped to its block).
   * Absent for non-PHP files and for PHP files in the global namespace.
   */
  phpNamespaceBlocks?: number;
  /**
   * The tree has ERROR or MISSING nodes: tree-sitter recovered, and whatever
   * sat in the broken region may be missing from `entities`. Absent when the
   * file parsed cleanly.
   */
  hasParseErrors?: true;
  /**
   * A JSON, YAML or TOML file had more config entries than one file may emit
   * (`MAX_CONFIG_ENTRIES_PER_FILE`), so the rest are not in `entities`. Keys
   * left out by JSON's depth or array rule do not count. Absent otherwise.
   */
  configEntriesCapped?: true;
  receiverFactories?: Array<[string, string]>;
  receiverHeritage?: Array<[string, string]>;
  /**
   * PHP: sorted `Container.name` keys of abstract methods. The inherited
   * member walk takes one only when no other type in the chain declares the
   * member. Absent when the file has none.
   */
  phpAbstractMembers?: string[];
  receiverPackage?: string;
  /**
   * Java: `${srcIdentityKey ?? srcName}\0${dstName}` of each CALLS relationship
   * whose every call site also has a typed receiver relationship. When those
   * all resolve to another file, a same-named method in this file is not the
   * target.
   */
  receiverTypedCalls?: string[];
  /**
   * Java: `[Container.name, signatures]` for each method declared more than
   * once with different parameters: the erased parameter list of each
   * overload (`String,int`, `Map,T...`), in declaration order. The first is
   * the node of the bare key; each later one is the node whose identity key is
   * `Container.name(signature)`. Constructors are left out: a `new T()` stays
   * on the class node.
   */
  overloads?: Array<[string, string[]]>;
  /**
   * TypeScript, not a declaration file: the type names this file puts in the
   * global scope (a script's top-level types, a module's `declare global {}`).
   */
  tsGlobalTypes?: string[];
  /**
   * TypeScript, not a declaration file: present (true) when the file is a
   * module, so its types outside `declare global {}` are not globals. Absent
   * for a script, and in a summary written before it existed.
   */
  tsModule?: true;
  /**
   * Sorted names of members the parser extracts with no container, so their
   * key is the bare name a module-level function would have: a Rust function
   * in an `impl` or `trait` block, a JS/TS object-literal method, an
   * `X.prototype.m = function` assignment. A member call (`x.m()`,
   * ParsedRelationship.memberCall) may land on them (#1020). Absent when the
   * file has none.
   */
  bareMembers?: string[];
  /**
   * JS/TS and Python: sorted names of properties the file sets on an
   * instance, a prototype or a class to a function or module defined outside
   * the function doing it (`this.validate = validate`, `self.validate =
   * validate`, `A.prototype.validate = validate`, a class field or class-body
   * binding, an object mixed into a prototype). A member call of that name in
   * another file, a subclass's `this.validate()`, may reach a module-level
   * function through it, so it is not resolved as a member-only call
   * (ParsedRelationship.memberCall, #1020). Absent when the file has none.
   */
  propertyReferences?: string[];
  fileRole: RoleClassification;
}

// ---------------------------------------------------------------------------
// Language → grammar map
// ---------------------------------------------------------------------------

const GRAMMAR_MAP: Partial<Record<SupportedLanguages, any>> = {
  [SupportedLanguages.JavaScript]: JavaScript,
  [SupportedLanguages.TypeScript]: TypeScript.typescript,
  [SupportedLanguages.Python]: Python,
  [SupportedLanguages.Java]: Java,
  [SupportedLanguages.C]: C,
  [SupportedLanguages.CPlusPlus]: CPP,
  [SupportedLanguages.CSharp]: CSharp,
  [SupportedLanguages.Go]: Go,
  [SupportedLanguages.Rust]: Rust,
  [SupportedLanguages.Ruby]: Ruby,
  [SupportedLanguages.PHP]: PHP.php_only,
  [SupportedLanguages.Scala]: Scala,
  ...(Kotlin ? { [SupportedLanguages.Kotlin]: Kotlin } : {}),
  ...(Swift ? { [SupportedLanguages.Swift]: Swift } : {}),
  ...(R ? { [SupportedLanguages.R]: R } : {}),
  ...(SAS ? { [SupportedLanguages.SAS]: SAS } : {}),
  ...(Elixir ? { [SupportedLanguages.Elixir]: Elixir } : {}),
  ...(Make ? { [SupportedLanguages.Makefile]: Make } : {}),
  ...(Lua ? { [SupportedLanguages.Lua]: Lua } : {}),
  ...(Bash ? { [SupportedLanguages.Bash]: Bash } : {}),
  ...(Haskell ? { [SupportedLanguages.Haskell]: Haskell } : {}),
  ...(Zig ? { [SupportedLanguages.Zig]: Zig } : {}),
  ...(Html ? { [SupportedLanguages.HTML]: Html } : {}),
  ...(Xml ? { [SupportedLanguages.XML]: Xml } : {}),
  ...(PowerShell ? { [SupportedLanguages.PowerShell]: PowerShell } : {}),
  ...(Hcl ? { [SupportedLanguages.HCL]: Hcl } : {}),
  ...(Css ? { [SupportedLanguages.CSS]: Css } : {}),
};

// Capture key prefix → NodeKind string
const DEFINITION_KIND_MAP: Record<string, NodeKind> = {
  'definition.class':     'class',
  'definition.interface': 'interface',
  'definition.function':  'function',
  'definition.method':    'method',
  'definition.struct':    'class',
  'definition.enum':      'class',
  'definition.trait':     'trait',
  'definition.module':    'module',
  'definition.namespace': 'module',
  'definition.impl':      'class',
  'definition.type':      'class',
  'definition.property':  'function',
  // Its own kind, not 'function' (Ix#679 / decision D10). Rust const_item,
  // Scala val/var_definition, Java, C#, Swift and CSS keyframes all already
  // routed through here, so every one of them has been arriving as a function:
  // `ix search --kind function`, `ix inventory --kind function` and
  // `ix rank --kind function` have been counting constants as callable code.
  'definition.const':     'constant',
  'definition.static':    'function',
  'definition.macro':     'macro',
  'definition.union':     'class',
  'definition.typedef':   'class',
  'definition.template':  'class',
  'definition.record':    'class',
  'definition.delegate':  'class',
  'definition.annotation':'class',
  'definition.constructor':'method',
};

// Primitive / built-in types to exclude from REFERENCES edges
const TYPE_BUILTINS = new Set([
  // TypeScript / JavaScript
  'string', 'number', 'boolean', 'void', 'null', 'undefined', 'any', 'never',
  'unknown', 'object', 'bigint', 'symbol',
  // TypeScript utility types, now that generic arguments, arrays and unions
  // are referenced too. Only names no other language uses for its own types:
  // this set is shared, and `Buffer` or `Error` are real types elsewhere.
  'Record', 'Partial', 'Required', 'Readonly', 'ReadonlyArray', 'Pick', 'Omit',
  'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'InstanceType',
  'Awaited', 'PromiseLike', 'WeakMap', 'WeakSet',
  // Java / Kotlin / Scala
  'String', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Byte', 'Short',
  'Character', 'Object', 'Void', 'Int', 'Unit', 'Any', 'AnyVal', 'AnyRef',
  'Nothing', 'Null', 'Char', 'Number',
  // C#
  'decimal',
  // Python
  'int', 'str', 'float', 'bool', 'bytes', 'Optional', 'Union', 'List', 'Dict',
  'Set', 'Tuple', 'Type',
  // Rust
  'i8', 'i16', 'i32', 'i64', 'i128', 'u8', 'u16', 'u32', 'u64', 'u128',
  'f32', 'f64', 'usize', 'isize',
  // Go
  'int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64',
  'float32', 'float64', 'byte', 'rune', 'error',
  // Common stdlib collections / wrappers
  'Array', 'Map', 'Seq', 'Vector', 'Option', 'Future', 'Promise', 'Result',
  'Either', 'Try', 'IO', 'Observable', 'Iterator', 'Iterable',
  // C / C++
  'size_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t', 'int8_t',
  'int16_t', 'int32_t', 'int64_t',
]);

// Java: the `java.lang` types among TYPE_BUILTINS. A static use of one of them
// (`String.valueOf()`) is never looked up as a repo class.
const JAVA_LANG_TYPES = new Set(['String', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Byte', 'Short',
  'Character', 'Object', 'Void', 'Number', 'Iterable']);

// Builtins to exclude from CALLS edges — split by language family to avoid
// suppressing valid method names in other languages (e.g. `filter` is a Python
// builtin but also a common ORM method; `warn`/`error` are JS console methods
// but also valid Python logging method names).

// Keywords and pseudo-variables that are never valid call targets in any language.
const SHARED_BUILTINS = new Set([
  'if', 'for', 'while', 'return', 'new', 'this', 'self',
  'undefined', 'null', 'true', 'false',
  'println',  // Scala/Java/Kotlin/Rust standard-output builtin — noise in any language
]);

// Python-specific builtins (bare function calls like `len(x)`, `range(n)`, etc.)
const PYTHON_BUILTINS = new Set([
  ...SHARED_BUILTINS,
  'print', 'len', 'range', 'int', 'str', 'float', 'list', 'dict',
  'set', 'tuple', 'type', 'isinstance', 'super', 'property', 'enumerate',
  'zip', 'map', 'filter', 'sorted', 'any', 'all', 'min', 'max', 'sum',
  'open', 'repr', 'abs', 'round', 'hash', 'id', 'callable', 'iter', 'next',
  'vars', 'dir', 'getattr', 'setattr', 'hasattr', 'delattr',
]);

// JavaScript/TypeScript-specific builtins
const JS_BUILTINS = new Set([
  ...SHARED_BUILTINS,
  'console', 'log', 'warn', 'error', 'debug', 'info',
  'module', 'exports',
  'Promise', 'Array', 'Object', 'String', 'Number', 'Boolean', 'JSON',
  'Math', 'Date', 'Error', 'Map', 'Set', 'Symbol',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'process', 'Buffer', 'global', 'window', 'document',
  'require', 'fetch', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
]);

const R_BUILTINS = new Set([
  ...SHARED_BUILTINS,
  'library', 'require', 'source',
  'print', 'cat', 'message', 'warning', 'stop', 'sprintf', 'paste', 'paste0',
  'c', 'list', 'vector', 'matrix', 'array', 'data.frame',
  'length', 'nrow', 'ncol', 'dim', 'names', 'colnames', 'rownames',
  'head', 'tail', 'subset', 'merge', 'rbind', 'cbind', 'order', 'sort',
  'apply', 'lapply', 'sapply', 'vapply', 'tapply', 'mapply',
  'sum', 'mean', 'median', 'sd', 'var', 'min', 'max', 'abs',
  'round', 'floor', 'ceiling', 'sqrt', 'exp', 'log', 'log10',
  'as.character', 'as.numeric', 'as.integer', 'as.logical', 'as.factor',
  'is.character', 'is.numeric', 'is.integer', 'is.logical', 'is.null', 'is.na',
  'seq', 'seq_len', 'seq_along', 'rep', 'which', 'match', 'any', 'all', 'ifelse',
  'read.csv', 'write.csv', 'readRDS', 'saveRDS', 'load', 'save',
  'attr', 'attributes', 'class', 'inherits', 'structure',
  'nzchar', 'nchar', 'trimws', 'toupper', 'tolower', 'chartr', 'strsplit',
  'grep', 'grepl', 'regexpr', 'regmatches', 'sub', 'gsub',
  'isFALSE', 'isTRUE', 'missing', 'exists', 'get', 'assign', 'rm',
  'srcfile', 'srcref', 'getSrcref', 'getSrcFilename',
  'tryCatch', 'withCallingHandlers', 'try', 'simpleError', 'simpleCondition',
  'environment', 'parent.env', 'new.env', 'ls', 'rm',
  'Recall', 'do.call', 'match.arg', 'match.call', 'sys.call',
  'identical', 'stopifnot', 'switch', 'invisible', 'force',
  'numeric', 'character', 'logical', 'integer', 'complex', 'raw',
  'unlist', 'setdiff', 'union', 'intersect', 'unique', 'duplicated', 'table',
  'format', 'formatC', 'strtoi', 'chartr', 'startsWith', 'endsWith',
  'Reduce', 'Filter', 'Find', 'Map', 'Position',
  // base R functions whose names contain dots (not package::function calls)
  'on.exit', 'sys.call', 'sys.function', 'sys.frame', 'sys.nframe', 'sys.source',
  'proc.time', 'date.time',
  'file.path', 'file.exists', 'file.copy', 'file.remove', 'file.rename',
  'file.create', 'file.info', 'file.size', 'file.show',
  'dir.create', 'dir.exists',
  'Sys.time', 'Sys.sleep', 'Sys.getenv', 'Sys.setenv', 'Sys.getpid',
  'Sys.info', 'Sys.chmod', 'Sys.umask',
]);

// SAS-specific builtins: common PROC names and macro keywords that generate
// noise as CALLS edges (user-defined macros are what we want to track).
const SAS_BUILTINS = new Set([
  ...SHARED_BUILTINS,
  'print', 'means', 'freq', 'sort', 'import', 'export', 'contents', 'datasets',
  'sql', 'reg', 'logistic', 'glm', 'anova', 'ttest', 'format', 'report',
  'univariate', 'corr', 'mixed', 'phreg', 'lifetest', 'transpose', 'append',
  'put', 'let', 'do', 'end', 'goto', 'abort',
]);

// Per-language BUILTINS lookup — falls back to shared for languages without a
// specific set (e.g. Java, Go, Rust) so they only skip obvious non-calls.
function builtinsForLanguage(lang: SupportedLanguages): Set<string> {
  switch (lang) {
    case SupportedLanguages.Python:
      return PYTHON_BUILTINS;
    case SupportedLanguages.JavaScript:
    case SupportedLanguages.TypeScript:
      return JS_BUILTINS;
    case SupportedLanguages.R:
      return R_BUILTINS;
    case SupportedLanguages.SAS:
      return SAS_BUILTINS;
    default:
      return SHARED_BUILTINS;
  }
}

// ---------------------------------------------------------------------------
// Formats parsed without a tree-sitter grammar
// ---------------------------------------------------------------------------

/**
 * The one list of hand-parsed formats. parseFile dispatches on it and
 * isGrammarSupported reads it, so a format added here is both parsed and
 * picked by `ix verify` (#959: .proto was parsed but never verified).
 */
const HAND_PARSERS: Partial<Record<SupportedLanguages, (filePath: string, source: string) => FileParseResult>> = {
  [SupportedLanguages.YAML]: parseYamlFile,
  [SupportedLanguages.Dockerfile]: parseDockerfileFile,
  [SupportedLanguages.SQL]: parseSqlFile,
  [SupportedLanguages.JSON]: parseJsonFile,
  [SupportedLanguages.TOML]: parseTomlFile,
  [SupportedLanguages.Markdown]: parseMarkdownFile,
  [SupportedLanguages.LaTeX]: parseLatexFile,
  [SupportedLanguages.Proto]: parseProtoFile,
};

/** Returns true if a grammar is installed for the given file's language. */
export function isGrammarSupported(filePath: string): boolean {
  const language = languageFromPath(filePath);
  if (!language) return false;
  if (HAND_PARSERS[language]) return true;
  if (filePath.endsWith('.tsx')) return true; // TSX uses TypeScript.tsx, always available
  return GRAMMAR_MAP[language] !== undefined;
}

/** One tree-sitter grammar and whether it loaded on this machine. */
export interface GrammarStatus {
  /** A `SupportedLanguages` value, e.g. `kotlin`. */
  language: string;
  loaded: boolean;
  /**
   * The npm package that provides it. Present for grammars loaded through the
   * quiet optional path; absent for the statically imported ones, which load
   * or take this whole module down with them.
   */
  package?: string;
  /** First line of the load error, when `loaded` is false. */
  reason?: string;
}

/** `@scope/name/sub/path.js` -> `@scope/name`; `name/sub` -> `name`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * Every tree-sitter grammar this module knows, loaded or not, sorted by
 * language. Hand-parsed formats (YAML, SQL, ...) have no grammar and are not
 * listed. A grammar that did not load keeps the reason its import failed, so a
 * caller can say why a language's files went unparsed (#967).
 */
export function grammarStatus(): GrammarStatus[] {
  const out: GrammarStatus[] = [];
  const languages = new Set<SupportedLanguages>([
    ...(Object.keys(GRAMMAR_MAP) as SupportedLanguages[]),
    ...QUIET_GRAMMARS.keys(),
  ]);
  for (const language of languages) {
    const quiet = QUIET_GRAMMARS.get(language);
    const loaded = GRAMMAR_MAP[language] !== undefined;
    const entry: GrammarStatus = { language, loaded };
    if (quiet) entry.package = packageName(quiet.pkg);
    // A package that loaded but exposes no grammar (tree-sitter-xml without
    // its `xml` export) is still unavailable, and still owed a reason.
    if (!loaded) entry.reason = quiet?.reason ?? 'the package loaded but exports no grammar';
    out.push(entry);
  }
  return out.sort((a, b) => a.language.localeCompare(b.language));
}

// ---------------------------------------------------------------------------
// Parser instance (reused across calls)
// ---------------------------------------------------------------------------

let _parser: Parser | null = null;
let _currentGrammar: any = null;
const _queryCache = new Map<SupportedLanguages | 'tsx', { grammar: any; query: any }>();

function getParser(): Parser {
  if (!_parser) _parser = new Parser();
  return _parser;
}

function getCachedQuery(
  language: SupportedLanguages | 'tsx',
  grammar: any,
  querySource: string,
): any {
  const cached = _queryCache.get(language);
  if (cached && cached.grammar === grammar) return cached.query;
  const query = new Parser.Query(grammar, querySource);
  _queryCache.set(language, { grammar, query });
  return query;
}

function normalizeCapturedImport(rawValue: string, language: SupportedLanguages): string {
  const trimmed = rawValue.trim().replace(/\\\\/g, '/');
  const unwrapped = trimmed
    .replace(/^["'`<]/, '')
    .replace(/[>"'`]$/, '');

  if (language === SupportedLanguages.C || language === SupportedLanguages.CPlusPlus) {
    return unwrapped.replace(/^\.\/+/, '');
  }

  if (language === SupportedLanguages.Go) {
    return unwrapped.replace(/^\.+/, '');
  }

  if (language === SupportedLanguages.PHP) {
    const slashed = unwrapped.replace(/\\/g, '/');
    return slashed.split('/').filter(Boolean).pop() ?? slashed;
  }

  if (language === SupportedLanguages.SAS) {
    // Real SAS uses single backslashes in Windows paths (libname "&P.\SASData").
    // The general pre-normalization only collapses double backslashes, so do it
    // here before any path inspection.
    const slashed = unwrapped.replace(/\\/g, '/');
    // Unexpanded macro-var targets (&OUTFILE, &P.\dir) have no stable identity
    // until macro expansion — drop them so they create no bogus node/edge.
    if (slashed.includes('&')) return '';
    if (!slashed.includes('/')) {
      // fileref_source text: FILEREF or FILEREF(member.sas) — no path separators.
      const memberMatch = slashed.match(/^[A-Za-z_][A-Za-z0-9_]*\(([^)]+)\)$/);
      if (memberMatch) return memberMatch[1];
      return slashed;
    }
    // String-literal %include and LIBNAME paths → basename.
    const base = slashed.split('/').filter((s: string) => s !== '*').pop() ?? slashed;
    return base.replace(/^\.+/, '');
  }

  const rawMod = unwrapped.split('/').filter((s: string) => s !== '*').pop() ?? unwrapped;
  return rawMod.replace(/^\.+/, '');
}

/** The `as` name of a PHP `namespace_use_clause` (`C` in `A\B as C`), if any. */
function phpUseClauseAlias(clause: any): string | undefined {
  const alias = clause?.childForFieldName?.('alias');
  return alias?.type === 'name' && alias.text ? alias.text : undefined;
}

/** Unwrap an import specifier's surrounding quotes/brackets WITHOUT reducing it to
 *  a stem — preserving the leading "./", "../", and "@scope/" so the multi-repo
 *  dependency gate can distinguish relative (intra-repo) from package imports.
 *  Mirrors the pre-normalization in normalizeCapturedImport, minus the stem split. */
function unwrapImportSpecifier(rawValue: string): string {
  return rawValue
    .trim()
    .replace(/\\\\/g, '/')
    .replace(/^["'`<]/, '')
    .replace(/[>"'`]$/, '');
}

// Callee text that marks a call as an import helper: `importModule(...)`,
// `resolveIngestionModule(...)`, `require.resolve(...)`, `lazyImport(...)`.
const JS_IMPORT_HELPER_CALLEE = /import|require|module/i;
// Module paths a JS/TS runtime can load: the source and build extensions.
const JS_MODULE_PATH_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/**
 * The module path a JS/TS call passes to an import helper, or null.
 *
 * A dynamic `import("./x.js")` is already an IMPORTS edge (see the query), but
 * loaders often route the specifier through a helper first, e.g.
 * `importModule(resolveIngestionModule("../../../../core-ingestion/dist/languages.js"))`.
 * Deliberately conservative, because this infers an import from a string:
 *   - the callee's text must name importing (`JS_IMPORT_HELPER_CALLEE`),
 *   - the FIRST argument must be a plain string literal (no substitutions),
 *   - relative (`./`, `../`) and ending in a JS/TS module extension.
 * `readFileSync("./x.ts")` and `path.join(dir, "x.js")` are never matched. The
 * resolver then keeps the edge only when the path names exactly one tracked
 * file (mapping a build path such as `dist/x.js` back to `src/x.ts`).
 */
function jsTsHelperImportSpecifier(callNode: any): string | null {
  if (callNode?.type !== 'call_expression') return null;
  const fn = callNode.childForFieldName?.('function');
  if (!fn || (fn.type !== 'identifier' && fn.type !== 'member_expression')) return null;
  // The argument is checked before the callee: this runs for every call, and a
  // member callee's text spans its whole receiver chain -- in a long builder
  // chain (`b.step(x).step(y)...`) reading it per call is quadratic in the chain.
  const firstArg = callNode.childForFieldName?.('arguments')?.firstNamedChild;
  if (!firstArg) return null;
  if (firstArg.type !== 'string' &&
      !(firstArg.type === 'template_string' && !firstArg.namedChildren.some((c: any) => c.type === 'template_substitution'))) {
    return null;
  }
  const spec = unwrapImportSpecifier(firstArg.text);
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  if (!JS_MODULE_PATH_EXTENSION.test(spec)) return null;
  return JS_IMPORT_HELPER_CALLEE.test(fn.text) ? spec : null;
}

/**
 * Walk a JS/TS `import_statement` node and return its named/default bindings.
 * Namespace imports (`* as ns`) are intentionally skipped: a call like `ns.foo()`
 * already resolves to "foo" through the member_expression call query, so it needs
 * no rewrite. Purely additive — does not alter any emitted relationship.
 */
function extractJsImportBindings(stmtNode: any, rawSpec: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  if (!stmtNode || stmtNode.type !== 'import_statement') return out;
  let clause: any = null;
  for (let i = 0; i < stmtNode.namedChildCount; i++) {
    const c = stmtNode.namedChild(i);
    if (c.type === 'import_clause') { clause = c; break; }
  }
  if (!clause) return out;
  for (let i = 0; i < clause.namedChildCount; i++) {
    const child = clause.namedChild(i);
    if (child.type === 'identifier') {
      // `import dbg from "pkg"` — default import.
      if (child.text) out.push({ pkg: rawSpec, local: child.text, imported: 'default' });
    } else if (child.type === 'named_imports') {
      for (let j = 0; j < child.namedChildCount; j++) {
        const spec = child.namedChild(j);
        if (spec.type !== 'import_specifier') continue;
        const nameNode = spec.namedChild(0);
        const aliasNode = spec.namedChildCount > 1 ? spec.namedChild(1) : null;
        if (!nameNode || !nameNode.text) continue;
        const imported = nameNode.text;
        const local = aliasNode && aliasNode.text ? aliasNode.text : imported;
        out.push({ pkg: rawSpec, local, imported });
      }
    }
  }
  return out;
}

/**
 * Rust: the in-crate paths a file's top-level items bind to a name, as
 * `[name, path]` -- `mod stats;` → [stats, self::stats], `use crate::stats;` →
 * [stats, crate::stats], `use super::{stats as totals}` → [totals, super::stats].
 * Only paths that start at `crate`, `self` or `super`: any other first segment
 * is another crate, or a name this list already explains.
 */
function rustModuleAliases(rootNode: any): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const use = (node: any, prefix: string): void => {
    const join = (text: string): string => prefix ? `${prefix}::${text}` : text;
    if (node.type === 'identifier' || node.type === 'scoped_identifier') {
      const path = join(node.text);
      if (/^(crate|self|super)(::\w+)+$/.test(path)) out.push([path.slice(path.lastIndexOf('::') + 2), path]);
    } else if (node.type === 'use_as_clause') {
      const path = node.childForFieldName('path');
      const alias = node.childForFieldName('alias');
      if (path && alias && /^(crate|self|super)(::\w+)+$/.test(join(path.text))) out.push([alias.text, join(path.text)]);
    } else if (node.type === 'scoped_use_list') {
      const path = node.childForFieldName('path');
      const list = node.childForFieldName('list');
      if (list) use(list, path ? join(path.text) : prefix);
    } else if (node.type === 'use_list') {
      for (let i = 0; i < node.namedChildCount; i++) use(node.namedChild(i), prefix);
    }
  };
  for (let i = 0; i < rootNode.namedChildCount; i++) {
    const item = rootNode.namedChild(i);
    if (item.type === 'mod_item' && !item.childForFieldName('body')) {
      const name = item.childForFieldName('name')?.text;
      if (name) out.push([name, `self::${name}`]);
    } else if (item.type === 'use_declaration') {
      const argument = item.childForFieldName('argument');
      if (argument) use(argument, '');
    }
  }
  return out;
}

/** Rust: the type of the `impl` block around a node, for `impl Trait for Type` too. */
function rustImplType(node: any): string | null {
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (scope.type !== 'impl_item') continue;
    const type = scope.childForFieldName('type');
    const name = type?.type === 'generic_type' ? type.childForFieldName('type') : type;
    return name?.type === 'type_identifier' ? name.text : null;
  }
  return null;
}

/**
 * JS/TS: the `importAliases` key of a re-exported namespace -- `export * as ns
 * from 'x'` binds no local `ns`, so it is kept apart from the file's own
 * namespace imports, but an importer's `import { ns }` still names it.
 */
const JS_TS_NAMESPACE_EXPORT_KEY = (name: string): string => `export:${name}`;

/**
 * JS/TS: the name a statement binds a whole module to -- `ns` in
 * `import * as ns from 'x'`, in a top-level `const ns = require('x')`, and in
 * the re-export `export * as ns from 'x'` (what an importer's `import { ns }`
 * names; keyed by JS_TS_NAMESPACE_EXPORT_KEY). Resolves `ns.Base` heritage, as
 * Python's `import a.b as m` does.
 */
function jsTsNamespaceAlias(stmtNode: any): string | undefined {
  if (!stmtNode) return undefined;
  const child = (node: any, type: string): any => node?.namedChildren?.find((c: any) => c.type === type);
  if (stmtNode.type === 'import_statement') return child(child(child(stmtNode, 'import_clause'), 'namespace_import'), 'identifier')?.text;
  if (stmtNode.type === 'export_statement') {
    const exported = child(child(stmtNode, 'namespace_export'), 'identifier')?.text;
    return exported ? JS_TS_NAMESPACE_EXPORT_KEY(exported) : undefined;
  }
  if (stmtNode.type !== 'call_expression' || stmtNode.childForFieldName?.('function')?.text !== 'require') return undefined;
  const declarator = stmtNode.parent;
  if (declarator?.type !== 'variable_declarator') return undefined;
  if (declarator.childForFieldName?.('value')?.startIndex !== stmtNode.startIndex) return undefined;
  if (declarator.parent?.parent?.type !== 'program') return undefined;
  const name = declarator.childForFieldName?.('name');
  return name?.type === 'identifier' ? name.text : undefined;
}

/**
 * TypeScript: the `importAliases` key of a name a top-level CommonJS
 * destructuring binds (`const { Base } = require('x')`). The name is a member
 * of the module, not the module, so it is kept apart from `ns` aliases; it only
 * tells the resolver the name is bound.
 */
const TS_REQUIRE_BINDING_KEY = (name: string): string => `require:${name}`;

/**
 * TypeScript: what top-level CommonJS-style statements bind, as `[key, 'x']`.
 * `import ns = require('x')` and `const ns = require('x')` bind a whole module,
 * as `import * as ns` does; `const { Base } = require('x')` and
 * `const Base = require('x').Base` bind a member (TS_REQUIRE_BINDING_KEY). No
 * TypeScript import query sees any of them.
 */
function tsRequireAliases(root: any): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const requireSpec = (value: any): string | undefined => {
    if (value?.type !== 'call_expression' || value.childForFieldName?.('function')?.text !== 'require') return undefined;
    const arg = value.childForFieldName?.('arguments')?.namedChildren?.[0];
    return arg?.type === 'string' ? unwrapImportSpecifier(arg.text) : undefined;
  };
  for (const top of root?.namedChildren ?? []) {
    const stmt = top.type === 'export_statement' ? top.childForFieldName?.('declaration') : top;
    if (stmt?.type === 'import_statement') {
      const clause = stmt.namedChildren?.find((c: any) => c.type === 'import_require_clause');
      const name = clause?.namedChildren?.find((c: any) => c.type === 'identifier')?.text;
      const source = clause?.childForFieldName?.('source')?.text;
      if (name && source) out.push([name, unwrapImportSpecifier(source)]);
      continue;
    }
    if (stmt?.type !== 'lexical_declaration' && stmt?.type !== 'variable_declaration') continue;
    for (const declarator of stmt.namedChildren ?? []) {
      if (declarator.type !== 'variable_declarator') continue;
      const name = declarator.childForFieldName?.('name');
      let value = declarator.childForFieldName?.('value');
      const wholeModule = requireSpec(value);
      if (wholeModule !== undefined && name?.type === 'identifier') {
        out.push([name.text, wholeModule]);
        continue;
      }
      while (value?.type === 'member_expression') value = value.childForFieldName?.('object');
      const spec = wholeModule ?? requireSpec(value);
      if (spec === undefined) continue;
      const locals = name?.type === 'identifier' ? [name]
        : name?.type === 'object_pattern'
          ? (name.namedChildren ?? []).map((c: any) =>
            c.type === 'shorthand_property_identifier_pattern' ? c
              : c.type === 'pair_pattern' && c.childForFieldName?.('value')?.type === 'identifier' ? c.childForFieldName('value')
                : undefined)
          : [];
      for (const local of locals) if (local?.text) out.push([TS_REQUIRE_BINDING_KEY(local.text), spec]);
    }
  }
  return out;
}

const TS_GLOBAL_TYPE_NODES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
]);

/**
 * TypeScript: whether a file is a module -- it has a top-level import or
 * export. A module's own types are not globals; a script's are.
 */
function isTsModule(root: any): boolean {
  return (root?.namedChildren ?? []).some((stmt: any) => stmt.type === 'import_statement' || stmt.type === 'export_statement');
}

/**
 * TypeScript: the type names a file puts in the global scope -- every class,
 * interface, type alias and enum of a script (a file with no top-level import
 * or export), at the top level or in its namespaces (which merge across
 * scripts), and those in a module's `declare global {}`.
 */
function tsGlobalTypeNames(root: any): string[] {
  const names = new Set<string>();
  // A script's statements, and its namespaces' (`namespace App { export class Base {} }`).
  const collect = (stmts: any[]) => {
    for (let decl of stmts) {
      if (decl?.type === 'export_statement' || decl?.type === 'ambient_declaration' || decl?.type === 'expression_statement') {
        decl = decl.type === 'export_statement' ? decl.childForFieldName?.('declaration') : decl.namedChildren?.[0];
      }
      if (decl?.type === 'internal_module' || decl?.type === 'module') {
        if (decl.childForFieldName?.('name')?.type !== 'string') collect(decl.childForFieldName?.('body')?.namedChildren ?? []);
        continue;
      }
      if (!TS_GLOBAL_TYPE_NODES.has(decl?.type)) continue;
      const name = decl.childForFieldName?.('name')?.text;
      if (name) names.add(name);
    }
  };
  const top: any[] = root?.namedChildren ?? [];
  if (!isTsModule(root)) collect(top);
  for (const stmt of top) {
    // A module's `declare global { ... }`; `declare module 'x'` is not global.
    if (stmt.type !== 'ambient_declaration' || !stmt.children?.some((c: any) => c.type === 'global')) continue;
    collect(stmt.namedChildren?.find((c: any) => c.type === 'statement_block')?.namedChildren ?? []);
  }
  return [...names].sort();
}

const JS_TS_FUNCTION_NODES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'generator_function',
  'arrow_function',
  'method_definition',
]);

function jsTsBindingPatternContains(node: any, name: string): boolean {
  if (!node) return false;
  if ((node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') && node.text === name) {
    return true;
  }
  if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
    return jsTsBindingPatternContains(node.childForFieldName?.('pattern'), name);
  }
  if (node.type === 'assignment_pattern') {
    return jsTsBindingPatternContains(node.childForFieldName?.('left'), name);
  }
  if (node.type === 'object_assignment_pattern') {
    return jsTsBindingPatternContains(node.childForFieldName?.('left'), name);
  }
  if (node.type === 'pair_pattern') {
    return jsTsBindingPatternContains(node.childForFieldName?.('value'), name);
  }
  if (node.type === 'rest_pattern') {
    return jsTsBindingPatternContains(node.childForFieldName?.('argument') ?? node.namedChild(0), name);
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    if (jsTsBindingPatternContains(node.namedChild(i), name)) return true;
  }
  return false;
}

function jsTsTypeParametersContain(node: any, name: string): boolean {
  if (!node) return false;
  for (let i = 0; i < node.namedChildCount; i++) {
    const parameter = node.namedChild(i);
    if (parameter.type !== 'type_parameter') continue;
    const nameNode = parameter.childForFieldName?.('name') ?? parameter.namedChild(0);
    if (nameNode?.text === name) return true;
  }
  return false;
}

function jsTsDeclarationBinds(node: any, name: string, namespace: 'value' | 'type'): boolean {
  if (!node) return false;
  if (node.type === 'export_statement') {
    for (let i = 0; i < node.namedChildCount; i++) {
      if (jsTsDeclarationBinds(node.namedChild(i), name, namespace)) return true;
    }
    return false;
  }
  if (namespace === 'value' && (node.type === 'lexical_declaration' || node.type === 'variable_declaration')) {
    for (let i = 0; i < node.namedChildCount; i++) {
      const declarator = node.namedChild(i);
      if (declarator.type !== 'variable_declarator') continue;
      if (jsTsBindingPatternContains(declarator.childForFieldName?.('name') ?? declarator.namedChild(0), name)) return true;
    }
    return false;
  }
  const bindsValue = node.type === 'function_declaration' || node.type === 'generator_function_declaration' ||
    node.type === 'class_declaration' || node.type === 'enum_declaration';
  const bindsType = node.type === 'class_declaration' || node.type === 'type_alias_declaration' ||
    node.type === 'interface_declaration' || node.type === 'enum_declaration';
  if ((namespace === 'value' && bindsValue) || (namespace === 'type' && bindsType)) {
    return node.childForFieldName?.('name')?.text === name;
  }
  return false;
}

// `namedChildren` once rather than `namedChild(i)` per index: each indexed
// call walks the children from the start, so the loop was quadratic in the
// scope's size before it did any work.
function jsTsScopeDirectlyBinds(scope: any, name: string, namespace: 'value' | 'type'): boolean {
  for (const child of scope.namedChildren) {
    if (jsTsDeclarationBinds(child, name, namespace)) return true;
  }
  return false;
}

function jsTsFunctionHasVarBinding(node: any, name: string, isRoot = true): boolean {
  if (!node) return false;
  if (!isRoot && JS_TS_FUNCTION_NODES.has(node.type)) return false;
  if (node.type === 'variable_declaration' && jsTsDeclarationBinds(node, name, 'value')) return true;
  for (const child of node.namedChildren) {
    if (jsTsFunctionHasVarBinding(child, name, false)) return true;
  }
  return false;
}

/**
 * Answers of the two whole-scope scans behind `isJsTsImportShadowed`, for one
 * parse: node id -> `${kind}\0${namespace}\0${name}` -> result. Without it each
 * USE of an imported name rescanned every enclosing scope, so a file with 4,000
 * `it(...)` calls scanned its 4,000 top-level statements 4,000 times. Node ids
 * are unique only within one tree, hence one memo per parse.
 */
type JsTsShadowMemo = Map<number, Map<string, boolean>>;

function memoisedScan(memo: JsTsShadowMemo | undefined, node: any, key: string, scan: () => boolean): boolean {
  if (!memo) return scan();
  let forNode = memo.get(node.id);
  if (!forNode) {
    forNode = new Map();
    memo.set(node.id, forNode);
  }
  let result = forNode.get(key);
  if (result === undefined) {
    result = scan();
    forNode.set(key, result);
  }
  return result;
}

/** True when a declaration shadows an imported JS/TS name at this use. */
function isJsTsImportShadowed(
  identifierNode: any,
  name: string,
  namespace: 'value' | 'type',
  memo?: JsTsShadowMemo,
): boolean {
  let child = identifierNode;
  let scope = identifierNode?.parent;
  while (scope) {
    if (scope.type === 'statement_block' || scope.type === 'program') {
      if (memoisedScan(memo, scope, `scope\0${namespace}\0${name}`, () => jsTsScopeDirectlyBinds(scope, name, namespace))) {
        return true;
      }
    }
    if (namespace === 'value' && scope.type === 'catch_clause') {
      if (jsTsBindingPatternContains(scope.childForFieldName?.('parameter'), name)) return true;
    }
    if (namespace === 'value' && (scope.type === 'for_statement' || scope.type === 'for_in_statement')) {
      const initializer = scope.childForFieldName?.('initializer') ?? scope.childForFieldName?.('left');
      if (jsTsDeclarationBinds(initializer, name, 'value')) return true;
    }
    if (JS_TS_FUNCTION_NODES.has(scope.type)) {
      if (namespace === 'value') {
        // A method's name is a property of its class, not a binding in scope inside it.
        if (scope.type !== 'method_definition' && scope.childForFieldName?.('name')?.text === name) return true;
        if (jsTsBindingPatternContains(scope.childForFieldName?.('parameters'), name)) return true;
        const body = scope.childForFieldName?.('body');
        if (body && memoisedScan(memo, body, `var\0${name}`, () => jsTsFunctionHasVarBinding(body, name))) return true;
      } else if (jsTsTypeParametersContain(scope.childForFieldName?.('type_parameters'), name)) {
        return true;
      }
    }
    if (scope.type === 'class_declaration' || scope.type === 'class') {
      if (scope.childForFieldName?.('name')?.text === name) return true;
      if (namespace === 'type' && jsTsTypeParametersContain(scope.childForFieldName?.('type_parameters'), name)) return true;
    }
    child = scope;
    scope = child.parent;
  }
  return false;
}

/**
 * What the scope around one call site says about it (JS/TS and Python), from
 * `collectCallSiteScopes`.
 */
interface CallSiteScope {
  /**
   * A member call (`conn.validate()`, `this.save()`, `self.close()`) whose
   * receiver is not a module-scope name: `this` in a class, `super`, or a
   * name a parameter or local variable of an enclosing function binds.
   */
  localReceiver?: true;
  /**
   * A plain call (`validate()`) to a name a parameter or local variable of an
   * enclosing function binds, so not a module-scope declaration or import.
   */
  localCallee?: true;
}

/** What `collectCallSiteScopes` finds in a file. */
interface CallSiteScopes {
  /** Each call's scope facts, by call node id. */
  sites: Map<number, CallSiteScope>;
  /** FileParseResult.propertyReferences. */
  propertyReferences: Set<string>;
  /**
   * Call node ids of `super.m()` (JS/TS) and `super().m()` /
   * `super(Cls, self).m()` (Python): the receiver is `super` itself.
   */
  superCalls: Set<number>;
}

/** Mixin helpers that copy properties onto their first argument (`Object.assign`, `_.extend`). */
const MIXIN_FUNCTIONS = new Set(['assign', 'extend', 'merge', 'defaults', 'assignIn']);

/** Python names for the instance or class a method runs on. */
const PY_INSTANCE_NAMES = new Set(['self', 'cls']);

/** `X.prototype` */
function isPrototype(node: any): boolean {
  return node?.type === 'member_expression' && node.childForFieldName?.('property')?.text === 'prototype';
}

/** One function, block or class around a call, with the names it binds. */
interface CallScopeFrame {
  type: string;
  end: number;
  /** Where the body starts: a call before it (a default value) is outside. */
  bodyStart: number;
  /** Every local binding: what a member call's receiver may name. */
  names: Set<string>;
  /**
   * The bindings other than a variable initialised with a function or class
   * (`const helper = () => ...`), which the parser extracts as an entity a
   * plain call should still reach.
   */
  calleeNames: Set<string>;
  /**
   * Locals that alias other names (`const m = utils`, `const { validate } =
   * utils`, `const m = o.impl ?? A`, Python `m = a`, a parameter defaulting to
   * a name, a loop variable over names), by the names at the roots of the
   * value (valueRoots). Such a local is local only when every root is: an
   * alias of a module-scope name (a namespace import, a module-level object)
   * may still reach a module function.
   */
  aliases?: Map<string, string[]>;
  /** Python `global x`: `x` here is the module's. */
  globals?: Set<string>;
  /** Bindings here are module scope (TypeScript namespace bodies). */
  moduleLike?: boolean;
  /** Never searched (a Python class body is not a scope its methods see). */
  hidden?: boolean;
  /** The frame this one is inside. */
  outer?: CallScopeFrame;
}

const JS_TS_SCOPE_FUNCTIONS = new Set([...JS_TS_FUNCTION_NODES, 'class_static_block']);
const JS_TS_SCOPE_BLOCKS = new Set(['statement_block', 'for_statement', 'for_in_statement', 'catch_clause', 'switch_body']);
const JS_TS_FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function', 'class']);
const JS_TS_SCOPE_WALK = [...JS_TS_SCOPE_FUNCTIONS, ...JS_TS_SCOPE_BLOCKS, 'class_body', 'internal_module', 'module',
  'lexical_declaration', 'variable_declaration', 'call_expression', 'new_expression', 'assignment_expression', 'object',
  'public_field_definition', 'field_definition'];
const PY_SCOPE_FUNCTIONS = new Set(['function_definition', 'lambda']);
const PY_SCOPE_COMPREHENSIONS = new Set(['list_comprehension', 'set_comprehension', 'dictionary_comprehension', 'generator_expression']);
const PY_SCOPE_WALK = [...PY_SCOPE_FUNCTIONS, ...PY_SCOPE_COMPREHENSIONS, 'class_definition',
  'assignment', 'augmented_assignment', 'for_statement', 'for_in_clause', 'as_pattern', 'named_expression',
  'global_statement', 'call', 'import_statement', 'import_from_statement'];

/** Every name a JS/TS binding pattern (parameter, declarator name) binds. */
function jsTsPatternNames(node: any, out: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      out.add(node.text);
      return;
    case 'required_parameter':
    case 'optional_parameter':
      jsTsPatternNames(node.childForFieldName?.('pattern'), out);
      return;
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      jsTsPatternNames(node.childForFieldName?.('left'), out);
      return;
    case 'pair_pattern':
      jsTsPatternNames(node.childForFieldName?.('value'), out);
      return;
    case 'rest_pattern':
      jsTsPatternNames(node.childForFieldName?.('argument') ?? node.namedChild(0), out);
      return;
    case 'formal_parameters':
    case 'object_pattern':
    case 'array_pattern':
      for (const child of node.namedChildren) jsTsPatternNames(child, out);
      return;
    default:
      return;
  }
}

/**
 * The names a JS/TS binding pattern gives a default (`{ validate = v }`,
 * `[a = v]`, `{ k: a = v }`, a parameter `a = v`), each with the roots of
 * that default (valueRoots). A name with no default, or whose default has no
 * roots, is left out.
 */
function jsTsPatternDefaults(node: any, out: Map<string, string[]>): void {
  if (!node) return;
  switch (node.type) {
    case 'required_parameter':
    case 'optional_parameter':
      jsTsPatternDefaults(node.childForFieldName?.('pattern'), out);
      return;
    case 'assignment_pattern':
    case 'object_assignment_pattern': {
      const left = node.childForFieldName?.('left');
      if (left?.type === 'identifier' || left?.type === 'shorthand_property_identifier_pattern') {
        const roots = valueRoots(node.childForFieldName?.('right'), false);
        if (roots !== undefined) out.set(left.text, roots);
      } else jsTsPatternDefaults(left, out);
      return;
    }
    case 'pair_pattern':
      jsTsPatternDefaults(node.childForFieldName?.('value'), out);
      return;
    case 'object_pattern':
    case 'array_pattern':
      for (const child of node.namedChildren) jsTsPatternDefaults(child, out);
      return;
    default:
      return;
  }
}

/** Every name a Python target (`a`, `a, (b, *c)`, a parameter) binds; never an attribute or subscript. */
function pythonTargetNames(node: any, out: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case 'identifier':
      out.add(node.text);
      return;
    case 'pattern_list':
    case 'tuple_pattern':
    case 'list_pattern':
    case 'list_splat_pattern':
    case 'dictionary_splat_pattern':
    case 'as_pattern_target':
    case 'parameters':
    case 'lambda_parameters':
      for (const child of node.namedChildren) pythonTargetNames(child, out);
      return;
    case 'typed_parameter':
      pythonTargetNames(node.namedChild(0), out);
      return;
    case 'default_parameter':
    case 'typed_default_parameter':
      pythonTargetNames(node.childForFieldName?.('name'), out);
      return;
    default:
      return;
  }
}

const PY_BINDING_COMPOUNDS = new Set(['block', 'if_statement', 'elif_clause', 'else_clause', 'try_statement',
  'except_clause', 'finally_clause', 'with_statement', 'for_statement', 'while_statement']);

/** Whether a Python statement binds `name` in the scope it belongs to (a def, class, import or assignment). */
function pythonStatementBinds(node: any, name: string): boolean {
  if (!node) return false;
  switch (node.type) {
    case 'decorated_definition':
      return pythonStatementBinds(node.childForFieldName?.('definition'), name);
    case 'function_definition':
    case 'class_definition':
      return node.childForFieldName?.('name')?.text === name;
    case 'import_statement':
    case 'import_from_statement': {
      const module = node.type === 'import_from_statement' ? node.childForFieldName?.('module_name') : undefined;
      for (const child of node.namedChildren) {
        if (child.id === module?.id) continue;
        const bound = child.type === 'aliased_import' ? child.childForFieldName?.('alias')?.text
          : child.type === 'dotted_name' ? child.namedChild(0)?.text : undefined;
        if (bound === name) return true;
      }
      return false;
    }
    case 'expression_statement':
      for (const child of node.namedChildren) {
        if (child.type !== 'assignment') continue;
        const names = new Set<string>();
        pythonTargetNames(child.childForFieldName?.('left'), names);
        if (names.has(name)) return true;
      }
      return false;
    default:
      if (!PY_BINDING_COMPOUNDS.has(node.type)) return false;
      for (const child of node.namedChildren) {
        if (pythonStatementBinds(child, name)) return true;
      }
      return false;
  }
}

/** Whether `name` at a Python call site is bound by the file: a module or enclosing function's def, import, assignment or parameter. */
function pythonNameBound(identifierNode: any, name: string, memo?: JsTsShadowMemo): boolean {
  for (let scope = identifierNode?.parent; scope; scope = scope.parent) {
    if (scope.type === 'function_definition' || scope.type === 'lambda') {
      const params = new Set<string>();
      pythonTargetNames(scope.childForFieldName?.('parameters'), params);
      if (params.has(name)) return true;
    }
    const body = scope.type === 'module' ? scope : scope.type === 'function_definition' ? scope.childForFieldName?.('body') : undefined;
    if (body && memoisedScan(memo, body, `py\0${name}`, () => body.namedChildren.some((stmt: any) => pythonStatementBinds(stmt, name)))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a JS/TS initialiser loads a module: `require('./a')`, `await
 * import('./a')`, `importModule(...)` (a callee named like JS_IMPORT_HELPER_CALLEE),
 * or a member of one (`require('./a').sub`). A local holding a module is not a
 * receiver that rules out the module's functions (`const api = require('./api');
 * api.validate()`).
 */
function jsTsLoadsModule(value: any): boolean {
  let node = value;
  for (;;) {
    if (!node) return false;
    const type = node.type;
    if (type === 'await_expression' || type === 'parenthesized_expression' || type === 'non_null_expression') node = node.namedChild(0);
    else if (type === 'member_expression') node = node.childForFieldName?.('object');
    else if (type === 'call_expression') {
      const fn = node.childForFieldName?.('function');
      return fn?.type === 'import' || (fn?.type === 'identifier' && JS_IMPORT_HELPER_CALLEE.test(fn.text));
    } else return false;
  }
}

/**
 * A root no frame binds: what a value that loads a module (`require('./a')`,
 * `importlib.import_module('a')`) or a parameter typed as one (`typeof A`,
 * `ModuleType`) aliases, so a local holding it is never a non-module local.
 */
const MODULE_ROOT = '\0module';

/** Python calls that return a module. */
const PY_MODULE_LOADERS = new Set(['importlib.import_module', 'import_module', '__import__']);

/**
 * The names a value may alias (`utils` in `const m = utils` and `const {
 * validate } = utils.sub`, both sides of `o.impl ?? A`, `a or b`, either
 * branch of a conditional, the elements of `[A, B]` or Python `a, b`), or
 * undefined when it computes a new value (a call, a literal, `this`). A value
 * that loads a module gives MODULE_ROOT.
 */
function valueRoots(value: any, python: boolean): string[] | undefined {
  if (!value) return undefined;
  const type = value.type;
  if (type === 'identifier') return [value.text];
  const many = (nodes: any[]): string[] | undefined => {
    const roots = nodes.flatMap(node => valueRoots(node, python) ?? []);
    return roots.length > 0 ? roots : undefined;
  };
  if (python) {
    switch (type) {
      case 'attribute': return valueRoots(value.childForFieldName?.('object'), python);
      case 'subscript': return valueRoots(value.childForFieldName?.('value'), python);
      case 'parenthesized_expression': case 'await': return valueRoots(value.namedChild(0), python);
      case 'boolean_operator':
        return many([value.childForFieldName?.('left'), value.childForFieldName?.('right')]);
      // `a if c else b`: the condition is not the value.
      case 'conditional_expression': return many([value.namedChild(0), value.namedChild(2)]);
      case 'expression_list': case 'tuple': case 'list': case 'set': return many(value.namedChildren);
      case 'call': return PY_MODULE_LOADERS.has(value.childForFieldName?.('function')?.text) ? [MODULE_ROOT] : undefined;
      default: return undefined;
    }
  }
  if (jsTsLoadsModule(value)) return [MODULE_ROOT];
  switch (type) {
    case 'member_expression': return valueRoots(value.childForFieldName?.('object'), python);
    case 'subscript_expression': return valueRoots(value.childForFieldName?.('object'), python);
    case 'await_expression': case 'parenthesized_expression': case 'non_null_expression':
    case 'as_expression': case 'satisfies_expression':
      return valueRoots(value.namedChild(0), python);
    case 'binary_expression': {
      const op = value.childForFieldName?.('operator')?.type;
      return op === '??' || op === '||' || op === '&&'
        ? many([value.childForFieldName?.('left'), value.childForFieldName?.('right')])
        : undefined;
    }
    case 'ternary_expression':
      return many([value.childForFieldName?.('consequence'), value.childForFieldName?.('alternative')]);
    case 'array': return many(value.namedChildren);
    default: return undefined;
  }
}

/**
 * What a parameter aliases: the roots of its default value (`mod = A`,
 * Python `mod=a`), or MODULE_ROOT when its type says it holds a module
 * (`mod: typeof A`, Python `mod: ModuleType`). Undefined for a plain parameter.
 */
function parameterRoots(param: any, python: boolean): string[] | undefined {
  const type = param?.childForFieldName?.('type');
  if (python ? /\bModuleType\b/.test(type?.text ?? '') : /^:\s*typeof\b/.test(type?.text ?? '')) return [MODULE_ROOT];
  // JavaScript writes a default as `mod = A` (assignment_pattern), TypeScript
  // and Python as a `value` field.
  const value = !python && param?.type === 'assignment_pattern' ? param.childForFieldName?.('right') : param?.childForFieldName?.('value');
  return valueRoots(value, python);
}

/** AMD loaders: `define([...deps], factory)`, `require([...deps], callback)`. */
const AMD_LOADERS = new Set(['define', 'require', 'requirejs']);

/**
 * Prefix of an alias root that is looked up from outside the frame that binds
 * the alias: an argument an IIFE passes in is evaluated where the call is, so
 * the function's own parameters do not shadow it.
 */
const OUTER_ROOT = '\0outer:';

/** A JS function literal invoked where it is written, unwrapped through parentheses. */
const JS_TS_INVOKABLE_LITERALS = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);

function unwrapParens(node: any): any {
  let inner = node;
  while (inner?.type === 'parenthesized_expression') inner = inner.namedChild(0);
  return inner;
}

/** A call's arguments, without comments. */
function callArguments(call: any): any[] {
  const args = call.childForFieldName?.('arguments');
  return args?.type === 'arguments' ? args.namedChildren.filter((child: any) => child.type !== 'comment') : [];
}

/**
 * How many leading parameters of a UMD factory hold modules: in
 * `(function (root, factory) { define(['./dep'], factory); ...
 * factory(require('./dep')) })(this, function (dep) { ... })` the wrapper
 * calls (or hands to an AMD loader) the parameter the factory is passed as
 * (`position`), and whatever it passes there is a dependency. Every such
 * position counts as a module, whatever the wrapper passes
 * (`factory(root.Dep)` is a global library), which keeps the calls on them as
 * they were before #1020.
 */
function umdFactoryModuleCount(wrapper: any, position: number): number {
  const params = wrapper.childForFieldName?.('parameters') ?? wrapper.childForFieldName?.('parameter');
  const paramList = params?.type === 'formal_parameters' ? params.namedChildren.filter((child: any) => child.type !== 'comment') : [params];
  const param = paramList[position];
  const factory = param?.type === 'identifier' ? param.text
    : param?.type === 'required_parameter' && param.childForFieldName?.('pattern')?.type === 'identifier' ? param.childForFieldName('pattern').text
    : undefined;
  const body = wrapper.childForFieldName?.('body');
  if (!factory || !body) return 0;
  let count = 0;
  for (const inner of body.descendantsOfType('call_expression')) {
    const callee = inner.childForFieldName?.('function');
    const innerArgs = callArguments(inner);
    if (callee?.type === 'identifier' && callee.text === factory) {
      count = Math.max(count, innerArgs.length);
    } else if (callee?.type === 'identifier' && AMD_LOADERS.has(callee.text)) {
      const at = innerArgs.findIndex((child: any) => child.type === 'identifier' && child.text === factory);
      const deps = at > 0 ? innerArgs[at - 1] : undefined;
      if (deps?.type === 'array') count = Math.max(count, deps.namedChildren.filter((child: any) => child.type !== 'comment').length);
    }
  }
  return count;
}

/**
 * What the parameters of an invoked function literal alias, by position: the
 * roots of each argument, looked up from outside the function (OUTER_ROOT),
 * or a plain local (undefined) when the argument has no roots.
 */
function invokedArgumentRoots(args: any[]): Array<string[] | undefined> {
  const out: Array<string[] | undefined> = [];
  for (const arg of args) {
    // A spread hides which argument lands where.
    if (arg.type === 'spread_element') break;
    out.push(valueRoots(arg, false)?.map(root => (root === MODULE_ROOT ? root : OUTER_ROOT + root)));
  }
  return out;
}

/**
 * What each leading parameter of a JS function literal is bound to by the
 * call that invokes it where it is written, or hands it to a loader (#1020),
 * recorded by the function's node id: an AMD dependency
 * (`define(['./utils'], function (utils) {})`, `require` / `requirejs`) or a
 * UMD factory dependency holds a module (MODULE_ROOT), as surely as
 * `const utils = require('./utils')` does; an IIFE parameter
 * (`(function (lib) {})(require('./a'))`, `.call(this, a)`,
 * `.apply(this, [a])`) aliases its argument (invokedArgumentRoots); the
 * callback of a dynamic import's `then` (`import('./a').then(a => ...)`) takes
 * the module. A function with no entry keeps each parameter's own default.
 *
 * Read from the call, which the walk meets before the function inside it, so
 * nothing climbs the tree: `.parent` costs the depth of the node, which made
 * deeply nested callbacks quadratic.
 */
function recordInvocations(call: any, callee: any, out: Map<number, Array<string[] | undefined>>): void {
  // The callee decides first: most calls invoke nothing written in place, and
  // reading a call's arguments costs.
  const calleeType = callee?.type;
  if (calleeType === 'identifier') {
    if (!AMD_LOADERS.has(callee.text)) return;
    const args = callArguments(call);
    for (let i = 1; i < args.length; i++) {
      const deps = args[i - 1];
      if (!JS_TS_INVOKABLE_LITERALS.has(args[i].type) || deps.type !== 'array') continue;
      const elements = deps.namedChildren.filter((child: any) => child.type !== 'comment');
      if (elements.length && elements.every((child: any) => child.type === 'string')) {
        out.set(args[i].id, elements.map(() => [MODULE_ROOT]));
      }
    }
    return;
  }
  if (calleeType === 'parenthesized_expression' || JS_TS_INVOKABLE_LITERALS.has(calleeType)) {
    const invoked = unwrapParens(callee);
    if (!JS_TS_INVOKABLE_LITERALS.has(invoked?.type)) return;
    const args = callArguments(call);
    out.set(invoked.id, invokedArgumentRoots(args));
    // A UMD wrapper: a function it is passed may be the factory.
    args.forEach((arg, position) => {
      if (!JS_TS_INVOKABLE_LITERALS.has(arg.type)) return;
      const count = umdFactoryModuleCount(invoked, position);
      if (count > 0) out.set(arg.id, Array.from({ length: count }, () => [MODULE_ROOT]));
    });
    return;
  }
  if (calleeType !== 'member_expression') return;
  const method = callee.childForFieldName?.('property')?.text;
  if (method === 'then') {
    // `import('./api').then(api => api.validate())`: the promise of a module
    // hands its callback the module.
    if (!jsTsLoadsModule(callee.childForFieldName?.('object'))) return;
    const onFulfilled = callArguments(call)[0];
    if (JS_TS_INVOKABLE_LITERALS.has(onFulfilled?.type)) out.set(onFulfilled.id, [[MODULE_ROOT]]);
    return;
  }
  if (method !== 'call' && method !== 'apply') return;
  const fn = unwrapParens(callee.childForFieldName?.('object'));
  if (!JS_TS_INVOKABLE_LITERALS.has(fn?.type)) return;
  const args = callArguments(call);
  if (method === 'call') out.set(fn.id, invokedArgumentRoots(args.slice(1)));
  else if (method === 'apply' && args[1]?.type === 'array') {
    out.set(fn.id, invokedArgumentRoots(args[1].namedChildren.filter((child: any) => child.type !== 'comment')));
  }
}

/** Python calls that wrap a function and keep it callable as an attribute. */
const PY_FUNCTION_WRAPPERS = new Set(['staticmethod', 'classmethod', 'partial', 'functools.partial']);

/**
 * The name at the root of a value assigned to a property when it may be a
 * function defined elsewhere (`validate`, `mod.validate`, `validate.bind(this)`,
 * `staticmethod(validate)`), so a later `x.prop()` may call a module-level
 * function, not a method. A class-body binding (Python `v = validate`, a JS/TS
 * class field `validate = validate`) is such a property too. Null
 * for `this.m` (a method of the class); undefined for any other value.
 */
function referenceRoot(value: any, python: boolean): string | null | undefined {
  let node = value;
  for (;;) {
    if (!node) return undefined;
    const type = node.type;
    if (type === 'identifier' || type === 'shorthand_property_identifier') return node.text;
    if (type === 'this' || type === 'super') return null;
    if (type === 'parenthesized_expression' || type === 'non_null_expression' || type === 'as_expression') node = node.namedChild(0);
    else if (python ? type === 'attribute' : type === 'member_expression') node = node.childForFieldName?.('object');
    else if (!python && type === 'call_expression') {
      // `validate.bind(this)`
      const fn = node.childForFieldName?.('function');
      if (fn?.type !== 'member_expression' || fn.childForFieldName?.('property')?.text !== 'bind') return undefined;
      node = fn.childForFieldName?.('object');
    } else if (python && type === 'call' && PY_FUNCTION_WRAPPERS.has(node.childForFieldName?.('function')?.text)) {
      // `staticmethod(validate)`
      node = node.childForFieldName?.('arguments')?.namedChild(0);
    } else return undefined;
  }
}

/** The name at the root of a member call's receiver (`a` in `a.b[0].m()`), or the node there. */
function receiverRoot(node: any, python: boolean): any {
  let root = node;
  for (;;) {
    if (!root) return root;
    const type = root.type;
    if (python ? type === 'attribute' : type === 'member_expression') root = root.childForFieldName?.('object');
    else if (type === 'subscript' || type === 'subscript_expression') root = root.childForFieldName?.(python ? 'value' : 'object');
    else if (type === 'non_null_expression' || type === 'parenthesized_expression') root = root.namedChild(0);
    else return root;
  }
}

/**
 * The property names along a member call's receiver, root first (`utils` in
 * `this.utils.validate()`, `a`, `b` in `x.a[0].b.m()`). A property holding a
 * reference (`this.utils = utils`) can make the receiver a module, not a
 * non-module local.
 */
function receiverProperties(node: any, python: boolean): string[] {
  const props: string[] = [];
  let root = node;
  while (root) {
    const type = root.type;
    if (python ? type === 'attribute' : type === 'member_expression') {
      const prop = root.childForFieldName?.(python ? 'attribute' : 'property')?.text;
      if (prop) props.push(prop);
      root = root.childForFieldName?.('object');
    } else if (type === 'subscript' || type === 'subscript_expression') root = root.childForFieldName?.(python ? 'value' : 'object');
    else if (type === 'non_null_expression' || type === 'parenthesized_expression') root = root.namedChild(0);
    else break;
  }
  return props.reverse();
}

/**
 * Scope facts for every call in a JS/TS or Python tree, by call node id: which
 * member calls have a receiver bound inside a function (`conn.validate()` with
 * `conn` a parameter, `self.close()`, `this.save()`), and which plain calls
 * name a parameter or local (`def use(validate): validate()`). Neither can
 * denote a module-level function of that name (#1020).
 *
 * One walk in document order with the enclosing scopes on a stack (`.parent`
 * rebuilds the path from the root on every call in these bindings). A name is
 * local to a function when the function binds it anywhere (`var`, a Python
 * assignment after the call), so a call is decided after the walk, once each
 * scope holds all its names. Imports inside a function and nested function and
 * class declarations do not count as locals: the first name a module, the
 * others an entity the parser extracts.
 */
function collectCallSiteScopes(root: any, python: boolean, checkBudget: () => void): CallSiteScopes {
  const frames: CallScopeFrame[] = [];
  // Each call with its innermost frame: the frames link outward, so a call
  // costs no copy of the stack.
  const pending: Array<{ id: number; start: number; frame?: CallScopeFrame; name: string; receiver: boolean }> = [];
  const result = new Map<number, CallSiteScope>();
  const superCalls = new Set<number>();
  // JS: what the call around a function literal binds its parameters to, by
  // the function's node id (recordInvocations).
  const invocations = new Map<number, Array<string[] | undefined>>();
  // The method name of each member call, and every property name the file
  // assigns a reference to (`this.validate = validate`, `{ validate }`): a call
  // of such a name may reach a module-level function through the property, so
  // it is never a member-only call.
  const memberNames = new Map<number, string>();
  // The properties along each member call's receiver (`utils` in
  // `this.utils.validate()`): one assigned a reference (`this.utils = utils`)
  // may hold a module, so the call is not member-only either.
  const receiverPropertyNames = new Map<number, string[]>();
  const assignedProperties = new Set<string>();
  // The subset set on an instance, a prototype or a class (`this.validate =
  // validate`, `self.validate = validate`, `A.prototype.validate = validate`,
  // a class field, a prototype mixin): a subclass in another file inherits
  // them, so they go out with the file (CallSiteScopes.propertyReferences).
  const instanceProperties = new Set<string>();
  // Property assignments whose value is rooted at a name, decided after the
  // walk: a parameter or local (`this.loader = loader`) holds no module function.
  const pendingProperties: Array<{ prop: string; start: number; frame?: CallScopeFrame; name: string; instance: boolean }> = [];
  const assignProperty = (prop: string | undefined, value: any, start: number, instance: boolean): void => {
    if (!prop) return;
    const root = referenceRoot(value, python);
    const frame = frames[frames.length - 1];
    if (typeof root === 'string') pendingProperties.push({ prop, start, frame, name: root, instance });
    else if (root === undefined) {
      for (const name of valueRoots(value, python) ?? []) pendingProperties.push({ prop, start, frame, name, instance });
    }
  };
  // JS: object literals whose properties land on a prototype or instance
  // (`A.prototype = { ... }`, `Object.assign(A.prototype, { ... })`), by node id.
  const instanceObjects = new Set<number>();
  // JS: a prototype or `this` mixin from a value whose properties this file
  // cannot list (`Object.assign(A.prototype, require('./helpers'))`): any
  // `this.m()` here may call a module function. Names are decided after the
  // walk: mixing in a parameter or local (`Object.assign(this, options)`) is not.
  let opaqueMixin = false;
  const opaqueMixinSources: Array<{ start: number; frame?: CallScopeFrame; name: string }> = [];
  // Member calls on `this` (JS) or `self` / `cls` (Python), by call node id.
  const instanceCalls = new Set<number>();
  // The properties this file sets on `this` / `self` or declares as class
  // fields or attributes, whatever the value. `this.helpers.validate()` with
  // `helpers` not among them reads a property a base class in another file
  // sets, which may hold a module, so it is not a member-only call.
  const ownProperties = new Set<string>();
  // `Object.assign(A.prototype, ...)`, `_.extend(this, ...)` (MIXIN_FUNCTIONS).
  const recordMixin = (call: any): void => {
    const [target, ...sources] = callArguments(call).map(unwrapParens);
    if (target?.type !== 'this' && !isPrototype(target)) return;
    for (const source of sources) {
      if (source.type === 'object') instanceObjects.add(source.id);
      // Another prototype brings methods, which resolve as members.
      else if (!isPrototype(source)) {
        const roots = valueRoots(source, false);
        if (roots === undefined || roots.includes(MODULE_ROOT)) opaqueMixin = true;
        else for (const name of roots) opaqueMixinSources.push({ start: source.startIndex, frame: frames[frames.length - 1], name });
      }
    }
  };
  const bindAlias = (frame: CallScopeFrame | undefined, names: Set<string>, roots: string[]): void => {
    if (!frame || frame.moduleLike) return;
    frame.aliases ??= new Map();
    for (const name of names) frame.aliases.set(name, roots);
  };
  const newFrame = (node: any, type: string, body?: any): CallScopeFrame => ({
    type, end: node.endIndex, bodyStart: body?.startIndex ?? node.startIndex, names: new Set(), calleeNames: new Set(),
    outer: frames[frames.length - 1],
  });
  const bind = (frame: CallScopeFrame | undefined, names: Set<string>, calleeToo = true): void => {
    if (!frame || frame.moduleLike) return;
    for (const name of names) {
      frame.names.add(name);
      if (calleeToo) frame.calleeNames.add(name);
    }
  };
  // Names bound to a value: an alias of its roots when it has any, else locals.
  const bindValue = (frame: CallScopeFrame | undefined, names: Set<string>, roots: string[] | undefined): void => {
    if (roots !== undefined) bindAlias(frame, names, roots);
    else bind(frame, names);
  };
  // JS/TS: a destructured name with a default (`{ validate = v }`) holds the
  // value or the default, so it aliases the default's roots too, like a plain
  // `validate = v` parameter. Returns the names left for bindValue.
  const bindPatternDefaults = (frame: CallScopeFrame | undefined, pattern: any, names: Set<string>,
    roots: string[] | undefined): Set<string> => {
    const defaults = new Map<string, string[]>();
    jsTsPatternDefaults(pattern, defaults);
    if (!defaults.size) return names;
    const rest = new Set(names);
    for (const [name, defaultRoots] of defaults) {
      if (!rest.delete(name)) continue;
      bindAlias(frame, new Set([name]), [...new Set([...(roots ?? []), ...defaultRoots])]);
    }
    return rest;
  };
  // A function's parameters, each a local or an alias of what it defaults to.
  // The first `invoked.length` take what the code invoking the function passes
  // there instead (recordInvocations).
  const bindParameters = (frame: CallScopeFrame, params: any, invoked: Array<string[] | undefined> = []): void => {
    const list = params?.type === (python ? 'parameters' : 'formal_parameters') || params?.type === 'lambda_parameters'
      ? params.namedChildren : [params];
    let index = 0;
    for (const param of list) {
      if (param?.type === 'comment') continue;
      const names = new Set<string>();
      if (python) pythonTargetNames(param, names);
      else jsTsPatternNames(param, names);
      const position = index++;
      let paramRoots: string[] | undefined;
      if (!python && param?.type === 'rest_pattern' && position < invoked.length) {
        // `...mods` collects every argument from here on.
        const rest = invoked.slice(position).flatMap(roots => roots ?? []);
        paramRoots = rest.length ? rest : undefined;
      } else paramRoots = position < invoked.length ? invoked[position] : parameterRoots(param, python);
      bindValue(frame, python ? names : bindPatternDefaults(frame, param, names, paramRoots), paramRoots);
      if (!python && param?.namedChildren?.some((c: any) => c.type === 'accessibility_modifier')) {
        for (const name of names) {
          ownProperties.add(name);
          for (const r of paramRoots ?? []) pendingProperties.push({ prop: name, start: param.startIndex, frame: frame.outer, name: r, instance: true });
        }
      }
    }
  };
  // The innermost function (Python: or class) a `var` / assignment belongs to.
  const functionFrame = (): CallScopeFrame | undefined => {
    for (let i = frames.length - 1; i >= 0; i--) {
      const type = frames[i].type;
      if (python ? PY_SCOPE_FUNCTIONS.has(type) || type === 'class_definition' : JS_TS_SCOPE_FUNCTIONS.has(type)) return frames[i];
    }
    return undefined;
  };
  // JS/TS: whether `this` at this point is an instance (or class) of a class body.
  const thisIsClassBound = (): boolean => {
    for (let i = frames.length - 1; i >= 0; i--) {
      const type = frames[i].type;
      if (type === 'class_body' || type === 'class_static_block') return true;
      if (type === 'method_definition') return frames[i - 1]?.type === 'class_body';
      if (type !== 'arrow_function' && JS_TS_SCOPE_FUNCTIONS.has(type)) return false;
    }
    return false;
  };
  const within = (frame: CallScopeFrame, node: any): boolean =>
    node.startIndex < frame.end || (node.startIndex === frame.end && node.endIndex === frame.end && node.startIndex === node.endIndex);

  for (const node of root.descendantsOfType(python ? PY_SCOPE_WALK : JS_TS_SCOPE_WALK)) {
    // Types are matched by name, and `lambda` / `class` are also keywords.
    if (!node.isNamed) continue;
    checkBudget();
    while (frames.length && !within(frames[frames.length - 1], node)) frames.pop();
    const type: string = node.type;
    const names = new Set<string>();
    if (python) {
      if (PY_SCOPE_FUNCTIONS.has(type)) {
        const frame = newFrame(node, type, node.childForFieldName?.('body'));
        bindParameters(frame, node.childForFieldName?.('parameters'));
        frames.push(frame);
      } else if (PY_SCOPE_COMPREHENSIONS.has(type)) {
        frames.push(newFrame(node, type));
      } else if (type === 'class_definition') {
        frames.push({ ...newFrame(node, type), hidden: true });
      } else if (type === 'assignment' || type === 'augmented_assignment' || type === 'for_statement') {
        const left = node.childForFieldName?.('left');
        const right = type === 'augmented_assignment' ? undefined : node.childForFieldName?.('right');
        if (left?.type === 'attribute') {
          const prop = left.childForFieldName?.('attribute')?.text;
          assignProperty(prop, right, node.startIndex, true);
          if (prop && PY_INSTANCE_NAMES.has(left.childForFieldName?.('object')?.text)) ownProperties.add(prop);
        }
        pythonTargetNames(left, names);
        const frame = functionFrame();
        // A class-body binding is an attribute: `v = staticmethod(validate)`
        // makes `self.v()` a call of `validate`.
        if (type === 'assignment' && left?.type === 'identifier' && frame?.type === 'class_definition') {
          assignProperty(left.text, right, node.startIndex, true);
          ownProperties.add(left.text);
        }
        // `m = a`, `m = o.impl or a`; a loop variable takes what it iterates over.
        const roots = left?.type === 'identifier' || type === 'for_statement' ? valueRoots(right, true) : undefined;
        bindValue(frame, names, roots);
      } else if (type === 'for_in_clause') {
        pythonTargetNames(node.childForFieldName?.('left'), names);
        bindValue(frames[frames.length - 1], names, valueRoots(node.childForFieldName?.('right'), true));
      } else if (type === 'as_pattern') {
        pythonTargetNames(node.childForFieldName?.('alias'), names);
        bind(functionFrame(), names);
      } else if (type === 'named_expression') {
        pythonTargetNames(node.childForFieldName?.('name'), names);
        bind(functionFrame(), names);
      } else if (type === 'import_statement' || type === 'import_from_statement') {
        // An import inside a function binds a module (or a name from one), not
        // a non-module local, even when another branch rebinds the name
        // (`try: import api` / `except ImportError: api = None`).
        const module = type === 'import_from_statement' ? node.childForFieldName?.('module_name') : undefined;
        for (const child of node.namedChildren) {
          if (child.id === module?.id) continue;
          if (child.type === 'aliased_import') names.add(child.childForFieldName?.('alias')?.text ?? '');
          // `import a.b` binds `a`.
          else if (child.type === 'dotted_name') names.add(child.namedChild(0)?.text ?? '');
        }
        names.delete('');
        const frame = functionFrame();
        if (frame && frame.type !== 'class_definition') bindAlias(frame, names, [MODULE_ROOT]);
      } else if (type === 'global_statement') {
        const frame = functionFrame();
        if (frame) {
          frame.globals ??= new Set();
          for (const child of node.namedChildren) if (child.type === 'identifier') frame.globals.add(child.text);
        }
      } else if (type === 'call') {
        const fn = node.childForFieldName?.('function');
        if (fn?.type === 'identifier') {
          pending.push({ id: node.id, start: node.startIndex, frame: frames[frames.length - 1], name: fn.text, receiver: false });
        } else if (fn?.type === 'attribute') {
          const member = fn.childForFieldName?.('attribute')?.text;
          if (member) memberNames.set(node.id, member);
          const object = fn.childForFieldName?.('object');
          if (object?.type === 'call' && object.childForFieldName?.('function')?.text === 'super') superCalls.add(node.id);
          const receiverProps = receiverProperties(object, true);
          if (receiverProps.length) receiverPropertyNames.set(node.id, receiverProps);
          const rootNode = receiverRoot(object, true);
          if (rootNode?.type === 'identifier') {
            pending.push({ id: node.id, start: node.startIndex, frame: frames[frames.length - 1], name: rootNode.text, receiver: true });
            if (PY_INSTANCE_NAMES.has(rootNode.text)) instanceCalls.add(node.id);
          } else if (rootNode?.type === 'call' && rootNode.childForFieldName?.('function')?.text === 'super') {
            result.set(node.id, { localReceiver: true });
          }
        }
      }
      continue;
    }
    if (JS_TS_SCOPE_FUNCTIONS.has(type)) {
      const frame = newFrame(node, type, node.childForFieldName?.('body'));
      // A named function expression's own name is visible only inside it. It
      // names an entity the parser extracts, so a plain call of it stays a call
      // of that function (recursion), like `const helper = () => ...`.
      if (type === 'function_expression' || type === 'function' || type === 'generator_function') {
        const own = node.childForFieldName?.('name');
        if (own) frame.names.add(own.text);
      }
      bindParameters(frame, node.childForFieldName?.('parameters') ?? node.childForFieldName?.('parameter'), invocations.get(node.id));
      frames.push(frame);
    } else if (JS_TS_SCOPE_BLOCKS.has(type)) {
      const frame = newFrame(node, type);
      // A namespace body is module scope: its names are what other files import.
      const outer = frames[frames.length - 1];
      if (type === 'statement_block' && (outer?.type === 'internal_module' || outer?.type === 'module')) frame.moduleLike = true;
      if (type === 'catch_clause') jsTsPatternNames(node.childForFieldName?.('parameter'), frame.names);
      let loopRoots: string[] | undefined;
      if (type === 'for_in_statement' && node.childForFieldName?.('kind')) {
        const declared = new Set<string>();
        jsTsPatternNames(node.childForFieldName?.('left'), declared);
        // `for (const m of [A, B])` takes what it iterates over; `in` gives keys.
        const of = node.children.some((child: any) => !child.isNamed && child.type === 'of');
        loopRoots = of ? valueRoots(node.childForFieldName?.('right'), false) : undefined;
        if (loopRoots !== undefined) bindAlias(frame, declared, loopRoots);
        else for (const name of declared) frame.names.add(name);
      }
      for (const name of frame.names) frame.calleeNames.add(name);
      frames.push(frame);
    } else if (type === 'class_body' || type === 'internal_module' || type === 'module') {
      frames.push({ ...newFrame(node, type), hidden: true });
    } else if (type === 'lexical_declaration' || type === 'variable_declaration') {
      // `let` / `const` belong to the enclosing block, `var` to the function.
      let frame: CallScopeFrame | undefined;
      if (type === 'variable_declaration') frame = functionFrame();
      else for (let i = frames.length - 1; i >= 0 && !frame; i--) {
        if (frames[i].moduleLike || JS_TS_SCOPE_BLOCKS.has(frames[i].type) || JS_TS_SCOPE_FUNCTIONS.has(frames[i].type)) frame = frames[i];
        else if (frames[i].hidden) break;
      }
      for (const declarator of node.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const pattern = declarator.childForFieldName?.('name');
        const declared = new Set<string>();
        jsTsPatternNames(pattern, declared);
        const value = declarator.childForFieldName?.('value');
        if (jsTsLoadsModule(value)) continue;
        const roots = valueRoots(value, false);
        if (roots !== undefined) {
          bindAlias(frame, bindPatternDefaults(frame, pattern, declared, roots), roots);
          continue;
        }
        const functionValued = pattern?.type === 'identifier' && JS_TS_FUNCTION_VALUES.has(value?.type);
        bind(frame, bindPatternDefaults(frame, pattern, declared, undefined), !functionValued);
      }
    } else if (type === 'assignment_expression') {
      const left = node.childForFieldName?.('left');
      if (left?.type === 'member_expression') {
        const object = left.childForFieldName?.('object');
        const right = node.childForFieldName?.('right');
        const prop = left.childForFieldName?.('property')?.text;
        assignProperty(prop, right, node.startIndex, object?.type === 'this' || isPrototype(object));
        if (prop && object?.type === 'this') ownProperties.add(prop);
        // `A.prototype = { validate }`
        if (isPrototype(left) && unwrapParens(right)?.type === 'object') instanceObjects.add(unwrapParens(right).id);
      } else if (left?.type === 'identifier') {
        const roots = valueRoots(node.childForFieldName?.('right'), false);
        if (roots !== undefined) {
          for (let f: CallScopeFrame | undefined = frames[frames.length - 1]; f; f = f.outer) {
            if (f.hidden || f.moduleLike) continue;
            if (f.names.has(left.text) || f.aliases?.has(left.text)) {
              const merged = [...(f.aliases?.get(left.text) ?? []), ...roots];
              f.names.delete(left.text);
              f.calleeNames.delete(left.text);
              bindAlias(f, new Set([left.text]), merged);
              break;
            }
          }
        }
      }
    } else if (type === 'public_field_definition' || type === 'field_definition') {
      // A class field holding a reference: `validate = validate`.
      const key = node.childForFieldName?.(type === 'field_definition' ? 'property' : 'name');
      if (key?.type === 'property_identifier') {
        assignProperty(key.text, node.childForFieldName?.('value'), node.startIndex, true);
        ownProperties.add(key.text);
      }
    } else if (type === 'object') {
      const instance = instanceObjects.has(node.id);
      for (const child of node.namedChildren) {
        let key: string | undefined;
        if (child.type === 'shorthand_property_identifier') {
          key = child.text;
          assignProperty(key, child, child.startIndex, instance);
        } else if (child.type === 'pair') {
          const keyNode = child.childForFieldName?.('key');
          if (keyNode?.type === 'property_identifier') {
            key = keyNode.text;
            assignProperty(key, child.childForFieldName?.('value'), child.startIndex, instance);
          }
        }
        if (instance && key) ownProperties.add(key);
      }
    } else if (type === 'call_expression' || type === 'new_expression') {
      const fn = node.childForFieldName?.(type === 'call_expression' ? 'function' : 'constructor');
      if (type === 'call_expression') recordInvocations(node, fn, invocations);
      if (fn?.type === 'identifier') {
        pending.push({ id: node.id, start: node.startIndex, frame: frames[frames.length - 1], name: fn.text, receiver: false });
      } else if (fn?.type === 'member_expression') {
        const member = fn.childForFieldName?.('property')?.text;
        if (member) memberNames.set(node.id, member);
        if (type === 'call_expression' && member !== undefined && MIXIN_FUNCTIONS.has(member)) recordMixin(node);
        const object = fn.childForFieldName?.('object');
        if (object?.type === 'super') superCalls.add(node.id);
        const receiverProps = receiverProperties(object, false);
        if (receiverProps.length) receiverPropertyNames.set(node.id, receiverProps);
        const rootNode = receiverRoot(object, false);
        if (rootNode?.type === 'this') {
          if (thisIsClassBound()) {
            result.set(node.id, { localReceiver: true });
            instanceCalls.add(node.id);
          }
        } else if (rootNode?.type === 'super') {
          result.set(node.id, { localReceiver: true });
        } else if (rootNode?.type === 'identifier') {
          pending.push({ id: node.id, start: node.startIndex, frame: frames[frames.length - 1], name: rootNode.text, receiver: true });
        }
      }
    }
  }

  // Whether `name` at `start` names a parameter or local. `receiver`: any local
  // counts; otherwise (a plain call) a local initialised with a function or
  // class is that entity, not an unrelated local.
  // An alias is local only when every name it aliases is; after an alias the
  // question is whether that root is any local at all.
  const isLocal = (name: string, start: number, innermost: CallScopeFrame | undefined, receiver: boolean): boolean => {
    // Lookups left for this question: `x = x`, a cycle or a long chain gives
    // up, which keeps the call as it was.
    let budget = 32;
    const lookup = (name: string, innermost: CallScopeFrame | undefined, aliased: boolean, depth: number): boolean => {
      if (--budget < 0 || depth > 8) return false;
      let frame = innermost;
      while (frame) {
        if (frame.hidden || frame.moduleLike || start < frame.bodyStart) {
          frame = frame.outer;
          continue;
        }
        if (frame.globals?.has(name)) return false;
        const roots = frame.aliases?.get(name);
        // The roots are looked up from this frame outward.
        const from: CallScopeFrame = frame;
        if (roots !== undefined) {
          return roots.every(root => (root.startsWith(OUTER_ROOT)
            ? lookup(root.slice(OUTER_ROOT.length), from.outer, true, depth + 1)
            : lookup(root, from, true, depth + 1)));
        }
        if ((receiver || aliased ? frame.names : frame.calleeNames).has(name)) return true;
        if (!receiver && frame.names.has(name)) return false;
        frame = frame.outer;
      }
      return false;
    };
    return lookup(name, innermost, false, 0);
  };
  for (const call of pending) {
    if (isLocal(call.name, call.start, call.frame, call.receiver)) {
      result.set(call.id, call.receiver ? { localReceiver: true } : { localCallee: true });
    }
  }
  for (const assigned of pendingProperties) {
    if (isLocal(assigned.name, assigned.start, assigned.frame, true)) continue;
    assignedProperties.add(assigned.prop);
    if (assigned.instance) instanceProperties.add(assigned.prop);
  }
  if (!opaqueMixin) opaqueMixin = opaqueMixinSources.some(source => !isLocal(source.name, source.start, source.frame, true));
  for (const [id, scope] of result) {
    if (!scope.localReceiver) continue;
    const member = memberNames.get(id);
    const receiverProps = receiverPropertyNames.get(id);
    if (opaqueMixin && instanceCalls.has(id)) result.delete(id);
    else if (instanceCalls.has(id) && receiverProps && !ownProperties.has(receiverProps[0])) result.delete(id);
    else if (member !== undefined && assignedProperties.has(member)) result.delete(id);
    else if (receiverProps?.some(prop => assignedProperties.has(prop))) result.delete(id);
  }
  return { sites: result, propertyReferences: instanceProperties, superCalls };
}

/**
 * Walk a JS/TS tree for provider-side public export names that differ from the
 * local entity name: `export { impl as format }` (no source) → {impl, format};
 * `export default function debug` → {debug, "default"}. Lets a provider advertise
 * a symbol by the name a consumer imports it as. A renaming re-export,
 * `export { impl as format } from './impl'`, is recorded with its source.
 * Purely additive.
 */
function extractJsExportPublicNames(rootNode: any): ExportPublicName[] {
  const out: ExportPublicName[] = [];
  const seen = new Set<string>();
  const visit = (node: any): void => {
    if (node.type === 'export_statement') {
      let source: string | undefined;
      let isDefault = false;
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (c.type === 'default') isDefault = true;
        if (c.type === 'string') source = c.text.slice(1, -1);
      }
      let clause: any = null;
      let decl: any = null;
      let defaultIdentifier: any = null;
      for (let i = 0; i < node.namedChildCount; i++) {
        const c = node.namedChild(i);
        if (c.type === 'export_clause') clause = c;
        else if (c.type === 'function_declaration' || c.type === 'class_declaration'
          || c.type === 'lexical_declaration' || c.type === 'generator_function_declaration') decl = c;
        else if (c.type === 'identifier') defaultIdentifier = c;
      }
      // `export { a as b }`: a is public as b. With `... from './x'`, a is an
      // export of './x' rather than a local entity, so the source goes along.
      if (clause) {
        for (let j = 0; j < clause.namedChildCount; j++) {
          const spec = clause.namedChild(j);
          if (spec.type !== 'export_specifier') continue;
          const localN = spec.namedChild(0);
          const pubN = spec.namedChildCount > 1 ? spec.namedChild(1) : null;
          if (!localN || !localN.text) continue;
          const local = localN.text;
          const pub = pubN && pubN.text ? pubN.text : local;
          if (pub !== local) {
            const k = `${local}\x00${pub}`;
            if (!seen.has(k)) { seen.add(k); out.push({ local, public: pub, ...(source !== undefined ? { source } : {}) }); }
          }
        }
      }
      // Named default declarations and `export default localName` advertise the
      // local entity under the public name "default".
      if (isDefault && (decl || defaultIdentifier)) {
        const nameNode = decl
          ? (decl.childForFieldName && decl.childForFieldName('name')) || decl.namedChild(0)
          : defaultIdentifier;
        const nm = nameNode?.text;
        if (nm) {
          const k = `${nm}\x00default`;
          if (!seen.has(k)) { seen.add(k); out.push({ local: nm, public: 'default' }); }
        }
      }
    }
    for (let i = 0; i < node.namedChildCount; i++) visit(node.namedChild(i));
  };
  visit(rootNode);
  return out;
}

function fileEntityName(filePath: string): string {
  return nodePath.basename(filePath);
}

function looksLikeCppHeader(source: string): boolean {
  return /\bclass\s+[A-Za-z_]\w*\b/.test(source)
    || /\bnamespace\s+[A-Za-z_]\w*\b/.test(source)
    || /\btemplate\s*</.test(source)
    || /\busing\s+namespace\b/.test(source)
    || /\b(public|private|protected)\s*:/.test(source)
    || /\b(virtual|constexpr|typename|friend|operator)\b/.test(source)
    || /\b[A-Za-z_]\w*::[A-Za-z_]\w*/.test(source);
}

function detectLanguageForSource(filePath: string, source: string): SupportedLanguages | null {
  const language = languageFromPath(filePath);
  if (language === SupportedLanguages.C && filePath.toLowerCase().endsWith('.h') && looksLikeCppHeader(source)) {
    return SupportedLanguages.CPlusPlus;
  }
  return language;
}

function countSourceLines(source: string): number {
  let lineCount = 1;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) lineCount++;
  }
  return lineCount;
}

function computeLineStarts(source: string): number[] {
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  return lineStarts;
}

/**
 * How deep a JSON file's keys become graph nodes: top-level keys and the keys
 * one level below them. That is a file's configuration surface
 * (`scripts.build`, `compilerOptions.strict`); what lies deeper in a report,
 * fixture or API dump is data, and says nothing about the architecture.
 */
const MAX_JSON_KEY_DEPTH = 2;

/**
 * The most `config_entry` nodes one JSON, YAML or TOML file may emit. A guard
 * against a single data file flooding the graph. YAML and TOML keep the first
 * in document order; JSON keeps every top-level key before any key below one.
 */
const MAX_CONFIG_ENTRIES_PER_FILE = 500;

/** `entities` holds the file node and then this file's config entries. */
const configEntriesFull = (entities: readonly ParsedEntity[]): boolean =>
  entities.length > MAX_CONFIG_ENTRIES_PER_FILE;

function parseYamlFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.YAML;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lineStarts = computeLineStarts(source);
  const lines = source.split(/\r?\n/);
  const stack: Array<{ indent: number; key: string }> = [];
  const keyLinePattern = /^(\s*)(?:-\s+)?([A-Za-z0-9_.-]+)\s*:.*$/;
  let capped = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const match = keyLinePattern.exec(line);
    if (!match) continue;
    if (configEntriesFull(entities)) {
      capped = true;
      break;
    }

    const indent = match[1].replace(/\t/g, '  ').length;
    const listPrefixWidth = line.trimStart().startsWith('- ') ? 2 : 0;
    const effectiveIndent = indent + listPrefixWidth;
    const key = match[2];
    while (stack.length > 0 && effectiveIndent <= stack[stack.length - 1].indent) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    const lineNumber = index + 1;
    const lineStartOffset = lineStarts[index] ?? 0;
    const startByte = lineStartOffset + match[1].length + listPrefixWidth;
    const endByte = Math.max(startByte + key.length, lineStartOffset + line.length);

    entities.push({
      name: key,
      kind: 'config_entry',
      lineStart: lineNumber,
      lineEnd: lineNumber,
      language,
      container: parent?.key,
    });

    chunks.push({
      name: key,
      chunkKind: 'config_key',
      lineStart: lineNumber,
      lineEnd: lineNumber,
      startByte,
      endByte,
      contentHash: crypto.createHash('sha256').update(line).digest('hex'),
      language,
      container: parent?.key,
    });

    relationships.push({
      srcName: parent?.key ?? fileName,
      dstName: key,
      predicate: 'CONTAINS',
    });

    if (listPrefixWidth === 0) {
      stack.push({ indent: effectiveIndent, key });
    }
  }

  if (chunks.length === 0) {
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: 1,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: 0,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(source).digest('hex'),
      language,
    });
  }

  return {
    filePath,
    language,
    entities,
    chunks,
    relationships,
    fileRole,
    ...(capped ? { configEntriesCapped: true as const } : {}),
  };
}

function parseTomlFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.TOML;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lineStarts = computeLineStarts(source);
  const lines = source.split(/\r?\n/);

  // [table] or [[array-of-tables]] headers set the current section context.
  const tableHeaderPattern = /^\s*\[{1,2}([^\[\]]+)\]{1,2}\s*(?:#.*)?$/;
  // key = value lines (bare keys, quoted keys, dotted keys).
  // Quoted keys handled separately to avoid ReDoS from spaces overlapping with \s*.
  const keyPattern = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_-][A-Za-z0-9_.-]*)\s*=/;

  let currentTable: string | null = null;
  const seenTablePaths = new Set<string>();
  let capped = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const tableMatch = tableHeaderPattern.exec(line);
    if (configEntriesFull(entities) && (tableMatch || keyPattern.test(line))) {
      capped = true;
      break;
    }
    if (tableMatch) {
      const tablePath = tableMatch[1].trim();
      currentTable = tablePath;
      const parts = tablePath.split('.');
      const lineNumber = i + 1;
      const startByte = lineStarts[i] ?? 0;

      // Emit intermediate nodes for each prefix segment (e.g. [a.b.c] → emit a, a.b)
      for (let p = 1; p < parts.length && !configEntriesFull(entities); p++) {
        const prefixPath = parts.slice(0, p).join('.');
        if (!seenTablePaths.has(prefixPath)) {
          seenTablePaths.add(prefixPath);
          const prefixKey = parts[p - 1];
          const prefixParent = p > 1 ? parts.slice(0, p - 1).join('.') : null;
          entities.push({
            name: prefixKey,
            kind: 'config_entry',
            lineStart: lineNumber,
            lineEnd: lineNumber,
            language,
            container: prefixParent ?? undefined,
          });
          relationships.push({
            srcName: prefixParent ?? fileName,
            dstName: prefixKey,
            predicate: 'CONTAINS',
          });
        }
      }

      // The prefixes took the last places: the table itself is past the limit.
      if (configEntriesFull(entities)) {
        capped = true;
        break;
      }

      const key = parts[parts.length - 1];
      const parent = parts.length > 1 ? parts.slice(0, -1).join('.') : null;

      seenTablePaths.add(tablePath);
      entities.push({
        name: key,
        kind: 'config_entry',
        lineStart: lineNumber,
        lineEnd: lineNumber,
        language,
        container: parent ?? undefined,
      });
      chunks.push({
        name: key,
        chunkKind: 'config_key',
        lineStart: lineNumber,
        lineEnd: lineNumber,
        startByte,
        endByte: startByte + line.length,
        contentHash: crypto.createHash('sha256').update(line).digest('hex'),
        language,
        container: parent ?? undefined,
      });
      relationships.push({
        srcName: parent ?? fileName,
        dstName: key,
        predicate: 'CONTAINS',
      });
      continue;
    }

    const keyMatch = keyPattern.exec(line);
    if (keyMatch) {
      const key = keyMatch[1].trim().replace(/^["']|["']$/g, '');
      const lineNumber = i + 1;
      const startByte = lineStarts[i] ?? 0;

      entities.push({
        name: key,
        kind: 'config_entry',
        lineStart: lineNumber,
        lineEnd: lineNumber,
        language,
        container: currentTable ?? undefined,
      });
      chunks.push({
        name: key,
        chunkKind: 'config_key',
        lineStart: lineNumber,
        lineEnd: lineNumber,
        startByte,
        endByte: startByte + line.length,
        contentHash: crypto.createHash('sha256').update(line).digest('hex'),
        language,
        container: currentTable ?? undefined,
      });
      relationships.push({
        srcName: currentTable ?? fileName,
        dstName: key,
        predicate: 'CONTAINS',
      });
    }
  }

  if (chunks.length === 0) {
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: 1,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: 0,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(source).digest('hex'),
      language,
    });
  }

  return {
    filePath, language, entities, chunks, relationships, fileRole,
    ...(capped ? { configEntriesCapped: true as const } : {}),
  };
}

function cleanHeadingName(raw: string): string {
  // 1. Strip VitePress anchor ID suffix {#...}
  // Use string methods to avoid ReDoS from overlapping \s* / [^}]+ quantifiers.
  let s = raw;
  const anchorStart = raw.lastIndexOf('{#');
  if (anchorStart !== -1) {
    const closeIdx = raw.indexOf('}', anchorStart + 2);
    if (closeIdx !== -1 && raw.slice(closeIdx + 1).trim() === '') {
      s = raw.slice(0, anchorStart).trimEnd();
    }
  }
  // 2. Unescape backslash-escaped angle brackets before HTML stripping
  s = s.replace(/\\</g, '\x01LT\x01').replace(/\\>/g, '\x01GT\x01');
  // 3. Protect inline code spans from HTML stripping
  const spans: string[] = [];
  s = s.replace(/`[^`]+`/g, (m) => { spans.push(m); return `\x00${spans.length - 1}\x00`; });
  // 4. Strip HTML tags (iteratively to handle split tags like <scr<x>ipt>).
  let prev: string;
  do {
    prev = s;
    s = s.replace(/<[^>]+>/g, '');
  } while (s !== prev);
  // 5. Restore inline code spans and strip their backtick delimiters
  s = s.replace(/\x00(\d+)\x00/g, (_, i) => spans[Number(i)].replace(/`/g, ''));
  // 6. Restore escaped angle brackets
  s = s.replace(/\x01LT\x01/g, '<').replace(/\x01GT\x01/g, '>');
  // 7. Strip VitePress stability markers (\* \*\* \*\*\*)
  s = s.replace(/\\\*+/g, '');
  // 8. Normalize whitespace
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s;
}

function parseMarkdownFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.Markdown;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lineStarts = computeLineStarts(source);
  const lines = source.split(/\r?\n/);

  let startLine = 0;

  // Parse YAML frontmatter delimited by --- ... ---
  if (lines[0]?.trim() === '---') {
    let fmEnd = -1;
    for (let j = 1; j < lines.length; j++) {
      if (lines[j].trim() === '---' || lines[j].trim() === '...') {
        fmEnd = j;
        break;
      }
    }
    if (fmEnd > 0) {
      startLine = fmEnd + 1;
      const endByte = (lineStarts[fmEnd] ?? 0) + lines[fmEnd].length;
      const fmContent = lines.slice(0, fmEnd + 1).join('\n');
      entities.push({ name: 'frontmatter', kind: 'frontmatter', lineStart: 1, lineEnd: fmEnd + 1, language });
      chunks.push({
        name: 'frontmatter',
        chunkKind: 'frontmatter',
        lineStart: 1,
        lineEnd: fmEnd + 1,
        startByte: 0,
        endByte,
        contentHash: crypto.createHash('sha256').update(fmContent).digest('hex'),
        language,
      });
      relationships.push({ srcName: fileName, dstName: 'frontmatter', predicate: 'CONTAINS' });
    }
  }

  // headingStack[level] = heading name currently active at that depth (1–6)
  const headingStack: (string | null)[] = [null, null, null, null, null, null, null];
  // \S[^\r\n]* requires content to start with non-whitespace, eliminating the
  // \s+/(.*\S) overlap that caused polynomial backtracking. Trailing whitespace
  // and closing ## markers are stripped in code below.
  const headingPattern = /^(#{1,6})[ \t]+(\S[^\r\n]*)$/;
  // Greedy .* with specific closing tag as anchor avoids (.*?)\s*$ overlap (ReDoS).
  const htmlHeadingPattern = /^<h([1-6])\b[^>]*>(.*)<\/h\1>/i;
  const headingLines: { level: number; name: string; lineNum: number; container: string | null }[] = [];

  // Bug 3 fix: track opening fence char+length so only matching delimiter closes the block
  let fenceState: { char: string; len: number } | null = null;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];

    // Toggle fenced code block — only close with same character and >= opening length
    const fenceMatch = /^(`{3,}|~{3,})/.exec(line.trimStart());
    if (fenceMatch) {
      const matchChar = fenceMatch[1][0];
      const matchLen = fenceMatch[1].length;
      if (fenceState === null) {
        fenceState = { char: matchChar, len: matchLen };
      } else if (matchChar === fenceState.char && matchLen >= fenceState.len) {
        fenceState = null;
      }
      continue;
    }
    if (fenceState !== null) continue;

    const headingMatch = headingPattern.exec(line);
    const htmlHeadingMatch = headingMatch ? null : htmlHeadingPattern.exec(line.trim());

    // Bug 2 fix: detect setext-style headings (text line followed by === or --- underline)
    let setextLevel: number | null = null;
    if (!headingMatch && !htmlHeadingMatch && line.trim() !== '') {
      const nextLine = lines[i + 1];
      if (nextLine !== undefined) {
        if (/^=+\s*$/.test(nextLine)) setextLevel = 1;
        else if (/^-+\s*$/.test(nextLine)) setextLevel = 2;
      }
    }

    if (!headingMatch && !htmlHeadingMatch && setextLevel === null) continue;

    const level = headingMatch ? headingMatch[1].length : (htmlHeadingMatch ? Number(htmlHeadingMatch![1]) : setextLevel!);
    // Strip optional ATX closing markers (e.g. "Title ##") that (.*\S) now includes.
    // Use string walk instead of regex to avoid ReDoS on +#+$ backtracking.
    let atxRaw = headingMatch ? headingMatch[2].trimEnd() : null;
    if (atxRaw !== null && atxRaw[atxRaw.length - 1] === '#') {
      let i = atxRaw.length - 1;
      while (i >= 0 && atxRaw[i] === '#') i--;
      if (i >= 0 && (atxRaw[i] === ' ' || atxRaw[i] === '\t')) atxRaw = atxRaw.slice(0, i);
    }
    const rawName = atxRaw !== null ? atxRaw : (htmlHeadingMatch ? htmlHeadingMatch![2] : line.trim());
    const name = cleanHeadingName(rawName);
    if (!name) continue;
    const lineNum = i + 1;

    if (setextLevel !== null) i++; // skip the underline line

    // Find nearest ancestor at a shallower level
    let container: string | null = null;
    for (let l = level - 1; l >= 1; l--) {
      if (headingStack[l] !== null) {
        container = headingStack[l];
        break;
      }
    }

    // Reset all deeper levels when a heading resets scope
    for (let l = level; l <= 6; l++) headingStack[l] = null;
    headingStack[level] = name;

    entities.push({ name, kind: 'heading', lineStart: lineNum, lineEnd: lineNum, language, container: container ?? undefined });
    relationships.push({ srcName: container ?? fileName, dstName: name, predicate: 'CONTAINS' });
    headingLines.push({ level, name, lineNum, container });
  }

  // Build one section chunk per heading spanning to the line before the next heading at the same or
  // shallower level. This ensures parent sections contain their nested sub-sections' content.
  for (let h = 0; h < headingLines.length; h++) {
    const { level: currentLevel, name, lineNum, container } = headingLines[h];
    let nextLineNum = sourceLineCount;
    for (let k = h + 1; k < headingLines.length; k++) {
      if (headingLines[k].level <= currentLevel) {
        nextLineNum = headingLines[k].lineNum - 1;
        break;
      }
    }
    const startByte = lineStarts[lineNum - 1] ?? 0;
    const endByte = nextLineNum < lines.length ? (lineStarts[nextLineNum] ?? source.length) : source.length;
    const sectionContent = lines.slice(lineNum - 1, nextLineNum).join('\n');
    chunks.push({
      name,
      chunkKind: 'section',
      lineStart: lineNum,
      lineEnd: nextLineNum,
      startByte,
      endByte,
      contentHash: crypto.createHash('sha256').update(sectionContent).digest('hex'),
      language,
      container: container ?? undefined,
    });
  }

  // Bug 1 fix: emit file_body when no section chunks exist, regardless of frontmatter chunk
  if (headingLines.length === 0) {
    const bodyLineStart = startLine + 1;
    const bodyStartByte = lineStarts[startLine] ?? 0;
    const bodyContent = source.slice(bodyStartByte);
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: bodyLineStart,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: bodyStartByte,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(bodyContent).digest('hex'),
      language,
    });
  }

  return { filePath, language, entities, chunks, relationships, fileRole };
}

// ---------------------------------------------------------------------------
// LaTeX / TeX (.tex, .sty, .cls, .ltx, .latex)
//
// Hand-rolled scanner rather than tree-sitter: there is no maintained Node
// tree-sitter-latex binding for this ABI, and TeX is a macro-expansion language
// whose custom-macro arities a static grammar cannot know — real grammars emit
// ERROR nodes on ordinary documents. A targeted single-pass scanner extracts the
// constructs Ix models (sectioning hierarchy, macro/environment/theorem defs,
// labels, package/file dependencies, ref/cite cross-references) and degrades
// gracefully on malformed input. O(n), deterministic.
// ---------------------------------------------------------------------------

const LATEX_SECTION_LEVELS: Record<string, number> = {
  part: 0, chapter: 1, section: 2, subsection: 3,
  subsubsection: 4, paragraph: 5, subparagraph: 6,
};
const LATEX_MACRO_DEFS = new Set([
  'newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand',
  'DeclareMathOperator', 'newcommandx', 'renewcommandx', 'providecommandx',
]);
const LATEX_CS_DEFS = new Set(['def', 'gdef', 'edef', 'xdef', 'let']);
// When a definition's target is one of these primitives the real name is built
// at expansion time (e.g. \def\csname foo\endcsname{...} defines "foo", not
// "csname"), so it is not statically knowable — skip rather than emit noise.
const LATEX_DYNAMIC_CS = new Set(['csname', 'endcsname']);
const LATEX_ENV_DEFS = new Set(['newenvironment', 'renewenvironment', 'newenvironmentx']);
const LATEX_THEOREM_DEFS = new Set(['newtheorem']);
const LATEX_PACKAGE_IMPORTS = new Set([
  'usepackage', 'RequirePackage', 'RequirePackageWithOptions',
  'documentclass', 'LoadClass', 'LoadClassWithOptions', 'documentstyle',
]);
const LATEX_FILE_INCLUDES = new Set([
  'input', 'include', 'subfile', 'subfileinclude', 'includeonly',
]);
const LATEX_BIB_INCLUDES = new Set(['bibliography', 'addbibresource']);
const LATEX_REF_CMDS = new Set([
  'ref', 'eqref', 'pageref', 'cref', 'Cref', 'autoref', 'nameref',
  'vref', 'vpageref', 'labelcref', 'cpageref', 'Autoref', 'fref', 'thref',
]);
const LATEX_CITE_CMDS = new Set([
  'cite', 'citep', 'citet', 'citealt', 'citealp', 'citeauthor', 'citeyear',
  'citeyearpar', 'Citep', 'Citet', 'Cite', 'textcite', 'parencite', 'footcite',
  'autocite', 'smartcite', 'citenum', 'fullcite', 'nocite', 'citealp',
]);
// Inside these environments backslashes are literal text, not commands; skip
// scanning their body so listings/verbatim content never produces spurious nodes.
const LATEX_VERBATIM_ENVS = new Set([
  'verbatim', 'verbatim*', 'Verbatim', 'BVerbatim', 'LVerbatim',
  'lstlisting', 'minted', 'comment', 'alltt', 'filecontents', 'filecontents*',
]);

function parseLatexFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.LaTeX;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lineStarts = computeLineStarts(source);
  const n = source.length;

  const lineAt = (idx: number): number => {
    let lo = 0, hi = lineStarts.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= idx) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans + 1;
  };

  // Read a balanced { ... } group starting at `open` (source[open] === '{').
  // Honors \{ and \} escapes. On imbalance, returns the rest of the source.
  const readBraceGroup = (open: number): { text: string; end: number } => {
    let depth = 0;
    for (let q = open; q < n; q++) {
      const cc = source[q];
      if (cc === '\\') { q++; continue; }
      if (cc === '{') depth++;
      else if (cc === '}') { depth--; if (depth === 0) return { text: source.slice(open + 1, q), end: q + 1 }; }
    }
    return { text: source.slice(open + 1, n), end: n };
  };

  // Read an optional [ ... ] group; stops at the first unescaped ] not nested in {}.
  const readOptGroup = (open: number): { text: string; end: number } => {
    let braceDepth = 0;
    for (let q = open + 1; q < n; q++) {
      const cc = source[q];
      if (cc === '\\') { q++; continue; }
      if (cc === '{') braceDepth++;
      else if (cc === '}') { if (braceDepth > 0) braceDepth--; }
      else if (cc === ']' && braceDepth === 0) return { text: source.slice(open + 1, q), end: q + 1 };
    }
    return { text: source.slice(open + 1, n), end: n };
  };

  // From `start`, greedily collect immediately-following { } (required) and [ ]
  // (optional) argument groups. Only spaces/tabs may separate them — never a
  // newline — so an unrelated brace group on a later line is not misattributed.
  const collectArgs = (start: number): { args: string[]; opts: string[]; end: number } => {
    const args: string[] = [];
    const opts: string[] = [];
    let p = start;
    for (;;) {
      let q = p;
      while (q < n && (source[q] === ' ' || source[q] === '\t')) q++;
      if (source[q] === '{') { const g = readBraceGroup(q); args.push(g.text); p = g.end; }
      else if (source[q] === '[') { const g = readOptGroup(q); opts.push(g.text); p = g.end; }
      else break;
    }
    return { args, opts, end: p };
  };

  // Strip nested commands/braces from a sectioning/environment title for a clean name.
  const cleanTitle = (raw: string): string =>
    raw.replace(/\\[a-zA-Z@]+\*?/g, '').replace(/[{}$]/g, '').replace(/\s+/g, ' ').trim();
  const csName = (raw: string): string => {
    const m = /\\([a-zA-Z@]+)/.exec(raw);
    return (m ? m[1] : raw.trim().replace(/^\\/, '')).trim();
  };
  const splitList = (raw: string): string[] =>
    raw.split(',').map(s => s.trim()).filter(Boolean);
  const ensureExt = (raw: string, ext: string): string =>
    /\.[a-zA-Z0-9]+$/.test(raw) ? raw : `${raw}${ext}`;

  // Sectioning hierarchy (levels 0..6); deepest active section is the live container.
  const sectionStack: (string | null)[] = [null, null, null, null, null, null, null];
  const sectionMarks: { name: string; level: number; line: number }[] = [];
  const envStack: { name: string }[] = [];
  const seenEnv = new Set<string>();
  const currentSection = (): string | null => {
    for (let l = 6; l >= 0; l--) if (sectionStack[l]) return sectionStack[l];
    return null;
  };
  // The containment parent for definitions, labels, environments and references
  // is the nearest enclosing SECTION (or the file). It deliberately does NOT use
  // the open-environment name: environment type names ("figure", "table") are not
  // unique within a file, and patch-builder resolves a CONTAINS edge's *source*
  // by bare name with no container hint — so an environment used as a parent would
  // be ambiguous and its children's edges would dangle. Sections (unique titles)
  // are safe parents. Environments are still recorded as section members.
  const container = (): string => currentSection() ?? fileName;

  const addImport = (rawSpec: string, dst: string, line: number): void => {
    if (!dst) return;
    entities.push({ name: dst, kind: 'module', lineStart: line, lineEnd: line, language });
    relationships.push({ srcName: fileName, dstName: dst, predicate: 'IMPORTS', importRaw: rawSpec });
  };
  const addDef = (name: string, kind: NodeKind, line: number): void => {
    if (!name) return;
    const cont = container();
    entities.push({ name, kind, lineStart: line, lineEnd: line, language, container: cont === fileName ? undefined : cont });
    relationships.push({ srcName: cont, dstName: name, predicate: 'CONTAINS' });
  };

  let i = 0;
  while (i < n) {
    const ch = source[i];
    if (ch === '%') { while (i < n && source[i] !== '\n') i++; continue; }
    if (ch !== '\\') { i++; continue; }

    // Read the control-sequence name. A single non-letter after '\' (\\, \%, \{,
    // \,, \$) is an escape/control symbol — consume and skip.
    let j = i + 1;
    if (j >= n) { i = j; continue; }
    const c0 = source[j];
    if (!/[a-zA-Z@]/.test(c0)) { i = j + 1; continue; }
    let k = j;
    while (k < n && /[a-zA-Z@]/.test(source[k])) k++;
    const name = source.slice(j, k);
    let after = k;
    if (source[after] === '*') after++; // starred form (\section*, \newtheorem*)
    const line = lineAt(i);

    if (LATEX_SECTION_LEVELS[name] !== undefined) {
      const { args, opts, end } = collectArgs(after);
      const title = cleanTitle(args[0] ?? opts[0] ?? '');
      if (title) {
        const level = LATEX_SECTION_LEVELS[name];
        let cont: string = fileName;
        for (let l = level - 1; l >= 0; l--) if (sectionStack[l]) { cont = sectionStack[l]!; break; }
        for (let l = level; l <= 6; l++) sectionStack[l] = null;
        sectionStack[level] = title;
        entities.push({ name: title, kind: 'section', lineStart: line, lineEnd: line, language, container: cont === fileName ? undefined : cont });
        relationships.push({ srcName: cont, dstName: title, predicate: 'CONTAINS' });
        sectionMarks.push({ name: title, level, line });
      }
      i = end; continue;
    }

    if (name === 'begin') {
      const { args, end } = collectArgs(after);
      const envName = (args[0] ?? '').trim();
      if (envName) {
        const cont = container();
        const key = `${cont}\x00${envName}`;
        if (!seenEnv.has(key)) {
          seenEnv.add(key);
          entities.push({ name: envName, kind: 'environment', lineStart: line, lineEnd: line, language, container: cont === fileName ? undefined : cont });
          relationships.push({ srcName: cont, dstName: envName, predicate: 'CONTAINS' });
        }
        envStack.push({ name: envName });
        if (LATEX_VERBATIM_ENVS.has(envName)) {
          // Jump to the matching \end so it pops normally. Tolerate whitespace
          // (\end {verbatim}, \end{ verbatim }) — all legal TeX.
          const esc = envName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const m = new RegExp(`\\\\end\\s*\\{\\s*${esc}\\s*\\}`).exec(source.slice(end));
          i = m ? end + m.index : n;
          continue;
        }
      }
      i = end; continue;
    }

    if (name === 'end') {
      const { args, end } = collectArgs(after);
      const envName = (args[0] ?? '').trim();
      // Pop to the nearest matching open environment; ignore stray \end gracefully.
      for (let s = envStack.length - 1; s >= 0; s--) {
        if (envStack[s].name === envName) { envStack.length = s; break; }
      }
      i = end; continue;
    }

    if (LATEX_MACRO_DEFS.has(name)) {
      let p = after;
      while (p < n && (source[p] === ' ' || source[p] === '\t')) p++;
      let macro: string | null = null;
      if (source[p] === '\\') { const m = /^\\([a-zA-Z@]+)/.exec(source.slice(p, p + 80)); if (m) { macro = m[1]; p += m[0].length; } }
      else if (source[p] === '{') { const g = readBraceGroup(p); macro = csName(g.text); p = g.end; }
      if (macro && !LATEX_DYNAMIC_CS.has(macro)) addDef(macro, 'function', line);
      i = p; continue;
    }

    if (LATEX_CS_DEFS.has(name)) {
      let p = after;
      while (p < n && (source[p] === ' ' || source[p] === '\t')) p++;
      if (source[p] === '\\') { const m = /^\\([a-zA-Z@]+)/.exec(source.slice(p, p + 80)); if (m) { if (!LATEX_DYNAMIC_CS.has(m[1])) addDef(m[1], 'function', line); p += m[0].length; } }
      i = p; continue;
    }

    if (LATEX_ENV_DEFS.has(name)) {
      const { args, end } = collectArgs(after);
      addDef((args[0] ?? '').trim(), 'class', line);
      i = end; continue;
    }
    if (LATEX_THEOREM_DEFS.has(name)) {
      const { args, end } = collectArgs(after);
      addDef((args[0] ?? '').trim(), 'class', line);
      i = end; continue;
    }

    if (LATEX_PACKAGE_IMPORTS.has(name)) {
      const { args, end } = collectArgs(after);
      for (const pkg of splitList(args[0] ?? '')) addImport(pkg, pkg, line);
      i = end; continue;
    }

    if (LATEX_FILE_INCLUDES.has(name)) {
      const { args, end } = collectArgs(after);
      for (const raw of splitList(args[0] ?? '')) addImport(raw, ensureExt(raw, '.tex'), line);
      i = end; continue;
    }
    // \import{dir}{file} / \subimport{dir}{file}: path is dir + file
    if (name === 'import' || name === 'subimport' || name === 'inputfrom' || name === 'subinputfrom') {
      const { args, end } = collectArgs(after);
      if (args.length >= 2 && args[1].trim()) {
        const dir = args[0].trim().replace(/\/?$/, '/');
        const raw = `${dir}${args[1].trim()}`;
        addImport(raw, ensureExt(raw, '.tex'), line);
      }
      i = end; continue;
    }
    if (LATEX_BIB_INCLUDES.has(name)) {
      const { args, end } = collectArgs(after);
      for (const raw of splitList(args[0] ?? '')) addImport(raw, ensureExt(raw, '.bib'), line);
      i = end; continue;
    }

    if (name === 'label') {
      const { args, end } = collectArgs(after);
      addDef((args[0] ?? '').trim(), 'label', line);
      i = end; continue;
    }
    if (name === 'bibitem') {
      const { args, end } = collectArgs(after);
      addDef((args[0] ?? '').trim(), 'label', line);
      i = end; continue;
    }

    if (LATEX_REF_CMDS.has(name) || LATEX_CITE_CMDS.has(name)) {
      const { args, end } = collectArgs(after);
      const src = container();
      for (const target of splitList(args[0] ?? '')) {
        relationships.push({ srcName: src, dstName: target, predicate: 'REFERENCES' });
      }
      i = end; continue;
    }

    // Unknown command: advance past the name only, so any cross-references nested
    // in its argument groups (e.g. \caption{... \ref{x}}, \footnote{\cite{y}}) are
    // still scanned as ordinary content on the next iterations.
    i = after;
  }

  // Section chunks: each spans to the line before the next section at the same or
  // shallower level, so a parent section's chunk includes its sub-sections.
  for (let h = 0; h < sectionMarks.length; h++) {
    const { name, level, line } = sectionMarks[h];
    let endLine = sourceLineCount;
    for (let m = h + 1; m < sectionMarks.length; m++) {
      if (sectionMarks[m].level <= level) { endLine = sectionMarks[m].line - 1; break; }
    }
    const startByte = lineStarts[line - 1] ?? 0;
    const endByte = endLine < lineStarts.length ? (lineStarts[endLine] ?? source.length) : source.length;
    const content = source.slice(startByte, endByte);
    chunks.push({
      name,
      chunkKind: 'section',
      lineStart: line,
      lineEnd: endLine,
      startByte,
      endByte,
      contentHash: crypto.createHash('sha256').update(content).digest('hex'),
      language,
    });
  }
  if (sectionMarks.length === 0) {
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: 1,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: 0,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(source).digest('hex'),
      language,
    });
  }

  return { filePath, language, entities, chunks, relationships, fileRole };
}

/** The heredocs a RUN, COPY or ADD opens, in order: `<<EOF`, `<<-EOF` (closing line may be tab-indented), `<<'EOF'`. */
function dockerfileHeredocs(instruction: string): Array<{ name: string; stripTabs: boolean }> {
  if (!/^\s*(?:ONBUILD\s+)?(?:RUN|COPY|ADD)\s/i.test(instruction)) return [];
  const words = instruction.match(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g) ?? [];
  return words.flatMap(word => {
    const match = /^\d*<<(-?)([^<]+)$/.exec(word);
    return match ? [{ name: match[2].replace(/['"\\]/g, ''), stripTabs: match[1] === '-' }] : [];
  });
}

/** The line-continuation character: `\`, unless an `# escape=` directive at the top of the file sets a backtick. */
function dockerfileEscape(lines: string[]): string {
  for (const line of lines) {
    const directive = /^\s*#\s*(syntax|check|escape)\s*=(.+)$/i.exec(line);
    if (!directive) break;
    if (directive[1].toLowerCase() === 'escape') return directive[2].trim() === '`' ? '`' : '\\';
  }
  return '\\';
}

function parseDockerfileFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.Dockerfile;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lines = source.split(/\r?\n/);
  const lineStarts = computeLineStarts(source);
  const stageNames: string[] = [];
  const escape = dockerfileEscape(lines);
  let pending = '';
  let logicalStartLine = 1;

  const pushChunk = (
    name: string | null,
    chunkKind: string,
    lineStart: number,
    lineEnd: number,
    startByte: number,
    endByte: number,
    content: string,
    container?: string,
  ) => {
    chunks.push({
      name,
      chunkKind,
      lineStart,
      lineEnd,
      startByte,
      endByte,
      contentHash: crypto.createHash('sha256').update(content).digest('hex'),
      language,
      container,
    });
  };

  const addInstruction = (instructionLine: string, lineStart: number, lineEnd: number, heredocBody = '') => {
    const trimmed = instructionLine.trim();
    if (!trimmed || trimmed.startsWith('#')) return;

    const instructionMatch = /^([A-Z]+)\b(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (!instructionMatch) return;

    const keyword = instructionMatch[1].toUpperCase();
    const argument = (instructionMatch[2] ?? '').trim();
    const startByte = lineStarts[lineStart - 1] ?? 0;
    const endByte = lineEnd < lines.length
      ? (lineStarts[lineEnd] ?? source.length) - 1
      : source.length;

    if (keyword === 'FROM') {
      // `FROM [--platform=<platform>] <image> [AS <name>]`: a flag is not the image.
      const fromMatch = /^(?:--\S+\s+)*([^\s]+)(?:\s+AS\s+([A-Za-z0-9._-]+))?/i.exec(argument);
      const baseImage = fromMatch?.[1] ?? argument;
      const stageName = fromMatch?.[2] ?? `stage-${stageNames.length}`;
      stageNames.push(stageName);

      entities.push({
        name: stageName,
        kind: 'config',
        lineStart,
        lineEnd,
        language,
      });
      relationships.push({
        srcName: fileName,
        dstName: stageName,
        predicate: 'CONTAINS',
      });
      pushChunk(stageName, 'build_stage', lineStart, lineEnd, startByte, endByte, instructionLine);

      if (baseImage) {
        entities.push({
          name: baseImage,
          kind: 'module',
          lineStart,
          lineEnd,
          language,
          container: stageName,
        });
        relationships.push({
          srcName: stageName,
          dstName: baseImage,
          predicate: 'IMPORTS',
        });
      }
      return;
    }

    const scope = stageNames[stageNames.length - 1];
    const entityName =
      keyword === 'COPY' || keyword === 'ADD'
        ? `${keyword.toLowerCase()}:${argument.split(/\s+/).find(token => token.length > 0) ?? keyword.toLowerCase()}`
        : keyword.toLowerCase();

    entities.push({
      name: entityName,
      kind: 'config_entry',
      lineStart,
      lineEnd,
      language,
      container: scope,
    });
    relationships.push({
      srcName: scope ?? fileName,
      dstName: entityName,
      predicate: 'CONTAINS',
    });
    pushChunk(entityName, 'docker_instruction', lineStart, lineEnd, startByte, endByte, instructionLine + heredocBody, scope);

    if (keyword === 'COPY') {
      const fromFlag = /--from=([^\s]+)/i.exec(argument)?.[1];
      if (fromFlag) {
        relationships.push({
          srcName: scope ?? fileName,
          dstName: fromFlag,
          predicate: 'IMPORTS',
        });
      }
    }
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    // Docker drops comment lines, and blank lines in a continuation, before it joins the lines.
    if (line.trimStart().startsWith('#') || (pending && !line.trim())) continue;
    const trimmedEnd = line.trimEnd();
    const lineContent = pending ? `${pending}\n${line}` : line;
    if (!pending) logicalStartLine = index + 1;

    // A doubled escape character is a literal one, not a continuation.
    if (trimmedEnd.endsWith(escape) && !trimmedEnd.endsWith(escape + escape)) {
      pending = lineContent.slice(0, lineContent.lastIndexOf(escape)).trimEnd();
      continue;
    }

    // A heredoc body belongs to the instruction that opens it, up to the closing line.
    let last = index;
    for (const { name, stripTabs } of dockerfileHeredocs(lineContent)) {
      let close = last + 1;
      while (close < lines.length && (stripTabs ? lines[close].replace(/^\t+/, '') : lines[close]) !== name) close++;
      if (close === lines.length) break;
      last = close;
    }

    const heredocBody = lines.slice(index + 1, last + 1).map(text => `\n${text}`).join('');
    addInstruction(lineContent, logicalStartLine, last + 1, heredocBody);
    index = last;
    pending = '';
  }

  if (pending) {
    addInstruction(pending, logicalStartLine, lines.length);
  }

  if (chunks.length === 0) {
    pushChunk(null, 'file_body', 1, Math.max(sourceLineCount, 1), 0, source.length, source);
  }

  return {
    filePath,
    language,
    entities,
    chunks,
    relationships,
    fileRole,
  };
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

/** Strip -- line comments and /* block comments *\/ from SQL source. */
function stripSqlComments(source: string): string {
  // Block comments: use indexOf to avoid ReDoS from regex backtracking
  let result = '';
  let i = 0;
  while (i < source.length) {
    const start = source.indexOf('/*', i);
    if (start === -1) { result += source.slice(i); break; }
    result += source.slice(i, start);
    const end = source.indexOf('*/', start + 2);
    if (end === -1) { result += source.slice(start).replace(/[^\n]/g, ' '); break; }
    result += source.slice(start, end + 2).replace(/[^\n]/g, ' ');
    i = end + 2;
  }
  // Line comments: [^\n]* is always linear (no backtracking possible)
  return result.replace(/--[^\n]*/g, match => ' '.repeat(match.length));
}

/** Extract unquoted table/view names following FROM, JOIN variants, INTO, UPDATE, REFERENCES. */
function extractSqlTableRefs(sql: string): string[] {
  const refs = new Set<string>();
  // FROM tbl, JOIN tbl, INTO tbl, UPDATE tbl, REFERENCES tbl
  const refPattern =
    /\b(?:FROM|JOIN|INNER\s+JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|FULL\s+JOIN|CROSS\s+JOIN|INTO|UPDATE|REFERENCES)\s+([A-Za-z0-9_.`"[\]]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = refPattern.exec(sql)) !== null) {
    refs.add(m[1].replace(/[`"[\]]/g, ''));
  }
  return [...refs];
}

function parseJsonFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.JSON;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];

  const isObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

  // One entity+chunk+edge for one object key. `path` is its parent's fully
  // qualified key, empty at the top level.
  const emit = (key: string, value: unknown, path: string, lineHint: number): void => {
    const fullPath = path ? `${path}.${key}` : key;
    entities.push({
      name: key,
      kind: 'config_entry',
      lineStart: lineHint,
      lineEnd: lineHint,
      language,
      container: path || undefined,
    });
    chunks.push({
      name: key,
      chunkKind: 'config_key',
      lineStart: lineHint,
      lineEnd: lineHint,
      startByte: 0,
      endByte: 0,
      contentHash: crypto
        .createHash('sha256')
        .update(`${fullPath}=${JSON.stringify(value)}`)
        .digest('hex'),
      language,
      container: path || undefined,
    });
    relationships.push({
      srcName: path || fileName,
      dstName: key,
      predicate: 'CONTAINS',
    });
  };

  let capped = false;
  try {
    const parsed: unknown = JSON.parse(source);
    // An array is a list of records, not configuration: the key holding it is
    // emitted and nothing inside it is, so neither is a top-level array's.
    if (isObject(parsed)) {
      // The limit is spent level by level, so one large object cannot starve
      // the top-level keys after it.
      const kept = new Map<Record<string, unknown>, string[]>();
      let room = MAX_CONFIG_ENTRIES_PER_FILE;
      let level = [parsed];
      for (let depth = 1; depth <= MAX_JSON_KEY_DEPTH; depth++) {
        const next: Array<Record<string, unknown>> = [];
        for (const object of level) {
          const keys = Object.keys(object);
          const taken = keys.slice(0, room);
          if (taken.length < keys.length) capped = true;
          room -= taken.length;
          kept.set(object, taken);
          for (const key of taken) {
            const child = object[key];
            if (isObject(child)) next.push(child);
          }
        }
        level = next;
      }
      // Emitted in document order, each key right after its parent.
      const emitKept = (object: Record<string, unknown>, path: string): void => {
        for (const key of kept.get(object) ?? []) {
          const child = object[key];
          emit(key, child, path, 1);
          if (isObject(child)) emitKept(child, path ? `${path}.${key}` : key);
        }
      };
      emitKept(parsed, '');
    }
  } catch {
    // Unparseable JSON: fall through to file_body chunk below
  }

  if (chunks.length === 0) {
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: 1,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: 0,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(source).digest('hex'),
      language,
    });
  }

  return {
    filePath, language, entities, chunks, relationships, fileRole,
    ...(capped ? { configEntriesCapped: true as const } : {}),
  };
}

function parseSqlFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.SQL;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lineStarts = computeLineStarts(source);
  const lines = source.split(/\r?\n/);
  const stripped = stripSqlComments(source);
  const strippedLines = stripped.split(/\r?\n/);

  // Matches: CREATE [OR REPLACE] [TEMP[ORARY]] [UNIQUE] <TYPE> [IF NOT EXISTS] <name>
  const createRe =
    /^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:UNIQUE\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|PROC|TRIGGER|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_.`"[\]]+)/i;

  // For INDEX ... ON tableName
  const indexOnRe = /\bON\s+([A-Za-z0-9_.`"[\]]+)/i;

  let statementLines: number[] = [];  // line indices (0-based) belonging to current statement
  let currentCreate: { kind: string; name: string; lineStart: number } | null = null;

  const flushStatement = (endLineIdx: number) => {
    if (!currentCreate) return;
    const lineEnd = endLineIdx + 1;
    const startByte = lineStarts[currentCreate.lineStart - 1] ?? 0;
    const endByte =
      lineEnd < lines.length ? (lineStarts[lineEnd] ?? source.length) - 1 : source.length;
    const statementText = strippedLines
      .slice(currentCreate.lineStart - 1, lineEnd)
      .join('\n');
    const rawContent = lines.slice(currentCreate.lineStart - 1, lineEnd).join('\n');

    const objType = currentCreate.kind.toUpperCase();
    const entityKind =
      objType === 'TABLE' ? 'table'
      : objType === 'VIEW' ? 'view'
      : objType === 'INDEX' ? 'config_entry'
      : 'function'; // FUNCTION, PROCEDURE, PROC, TRIGGER
    const chunkKind =
      objType === 'TABLE' ? 'create_table'
      : objType === 'VIEW' ? 'create_view'
      : objType === 'INDEX' ? 'create_index'
      : objType === 'TRIGGER' ? 'create_trigger'
      : 'create_function';

    entities.push({
      name: currentCreate.name,
      kind: entityKind,
      lineStart: currentCreate.lineStart,
      lineEnd,
      language,
    });
    chunks.push({
      name: currentCreate.name,
      chunkKind,
      lineStart: currentCreate.lineStart,
      lineEnd,
      startByte,
      endByte,
      contentHash: crypto.createHash('sha256').update(rawContent).digest('hex'),
      language,
    });
    relationships.push({ srcName: fileName, dstName: currentCreate.name, predicate: 'CONTAINS' });

    if (objType === 'INDEX') {
      // REFERENCES the table the index is ON
      const onMatch = indexOnRe.exec(statementText);
      if (onMatch) {
        relationships.push({
          srcName: currentCreate.name,
          dstName: onMatch[1].replace(/[`"[\]]/g, ''),
          predicate: 'REFERENCES',
        });
      }
    } else if (objType !== 'TABLE') {
      // Views, functions, procedures, triggers: extract table refs from body
      for (const ref of extractSqlTableRefs(statementText)) {
        if (ref !== currentCreate.name) {
          relationships.push({ srcName: currentCreate.name, dstName: ref, predicate: 'REFERENCES' });
        }
      }
    }

    currentCreate = null;
  };

  for (let i = 0; i < strippedLines.length; i++) {
    const line = strippedLines[i];

    if (!currentCreate) {
      const m = createRe.exec(line);
      if (m) {
        currentCreate = {
          kind: m[1],
          name: m[2].replace(/[`"[\]]/g, ''),
          lineStart: i + 1,
        };
      }
    }

    if (currentCreate && /;/.test(line)) {
      flushStatement(i);
    }
  }

  if (chunks.length === 0) {
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: 1,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: 0,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(source).digest('hex'),
      language,
    });
  }

  return { filePath, language, entities, chunks, relationships, fileRole };
}

// ---------------------------------------------------------------------------
// Protocol Buffers
// ---------------------------------------------------------------------------

// proto3 scalar types, plus proto2 spellings. Field types outside this set name
// another message or enum, which is the edge worth recording.
const PROTO_SCALARS = new Set([
  'double', 'float', 'int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64',
  'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'bool', 'string', 'bytes',
  'group',
]);

/** Blank comments and string bodies so braces and keywords inside them cannot
 *  be mistaken for structure. Length and newlines are preserved so line numbers
 *  and byte offsets stay accurate. */
function stripProtoNoise(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const two = source.slice(i, i + 2);
    if (two === '//') {
      const nl = source.indexOf('\n', i);
      const end = nl === -1 ? source.length : nl;
      out += ' '.repeat(end - i);
      i = end;
    } else if (two === '/*') {
      const close = source.indexOf('*/', i + 2);
      const end = close === -1 ? source.length : close + 2;
      out += source.slice(i, end).replace(_blankNonNewline, ' ');
      i = end;
    } else if (source[i] === '"' || source[i] === "'") {
      const quote = source[i];
      let j = i + 1;
      while (j < source.length && source[j] !== quote) {
        if (source[j] === '\\') j += 1;
        j += 1;
      }
      const end = Math.min(j + 1, source.length);
      // Keep the quotes so `import "x.proto"` is still recognisable; blank the body.
      out += quote + source.slice(i + 1, end - 1).replace(_blankNonNewline, ' ') + (end > i + 1 ? quote : '');
      i = end;
    } else {
      out += source[i];
      i += 1;
    }
  }
  return out;
}

// Statement keywords that can begin a line shaped like a field declaration.
// `option deprecated = 1;` in particular matches PROTO_FIELD_RE exactly, and
// without this would emit a REFERENCES edge to a node called "option".
const PROTO_STATEMENT_KEYWORDS = new Set([
  'option', 'reserved', 'extensions', 'extend', 'import', 'package', 'syntax',
  'oneof', 'rpc', 'returns', 'message', 'enum', 'service', 'group', 'public',
  'weak', 'stream',
]);

const PROTO_DEF_RE = /^\s*(message|enum|service)\s+([A-Za-z_]\w*)/;
const PROTO_RPC_RE =
  /^\s*rpc\s+([A-Za-z_]\w*)\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)/;
const PROTO_IMPORT_RE = /^\s*import\s+(?:public\s+|weak\s+)?"([^"]*)"/;
const PROTO_PACKAGE_RE = /^\s*package\s+([\w.]+)\s*;/;
const PROTO_FIELD_RE =
  /^\s*(?:repeated\s+|optional\s+|required\s+)?(map\s*<\s*[\w.]+\s*,\s*([\w.]+)\s*>|[\w.]+)\s+[A-Za-z_]\w*\s*=\s*\d+/;

function parseProtoFile(filePath: string, source: string): FileParseResult {
  const language = SupportedLanguages.Proto;
  const fileName = nodePath.basename(filePath);
  const sourceLineCount = countSourceLines(source);
  const fileRole = classifyFileRole(filePath);
  const entities: ParsedEntity[] = [
    { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
  ];
  const chunks: ParsedChunk[] = [];
  const relationships: ParsedRelationship[] = [];
  const lineStarts = computeLineStarts(source);
  const stripped = stripProtoNoise(source);
  const lines = stripped.split(/\r?\n/);
  const rawLines = source.split(/\r?\n/);

  interface OpenDef {
    name: string;
    kind: 'message' | 'enum' | 'service';
    lineStart: number;
    depth: number;
    container?: string;
  }
  const open: OpenDef[] = [];
  let depth = 0;

  const close = (def: OpenDef, lineEnd: number) => {
    const entityKind =
      def.kind === 'service' ? 'interface' : 'class';
    const chunkKind = def.kind === 'service' ? 'interface' : 'class';
    entities.push({ name: def.name, kind: entityKind, lineStart: def.lineStart, lineEnd, language });
    const startByte = lineStarts[def.lineStart - 1] ?? 0;
    const endByte =
      lineEnd < rawLines.length ? (lineStarts[lineEnd] ?? source.length) - 1 : source.length;
    chunks.push({
      name: def.name,
      chunkKind,
      lineStart: def.lineStart,
      lineEnd,
      startByte,
      endByte,
      contentHash: crypto
        .createHash('sha256')
        .update(rawLines.slice(def.lineStart - 1, lineEnd).join('\n'))
        .digest('hex'),
      language,
      ...(def.container ? { container: def.container } : {}),
    });
    relationships.push({
      srcName: def.container ?? fileName,
      dstName: def.name,
      predicate: 'CONTAINS',
    });
  };

  const addReference = (from: string | undefined, typeName: string) => {
    if (!from) return;
    const bare = typeName.replace(/^\./, '');
    const simple = bare.includes('.') ? bare.slice(bare.lastIndexOf('.') + 1) : bare;
    if (!simple || PROTO_SCALARS.has(bare) || simple === from) return;
    relationships.push({ srcName: from, dstName: simple, predicate: 'REFERENCES' });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const enclosing = open.length ? open[open.length - 1] : undefined;

    const pkg = PROTO_PACKAGE_RE.exec(line);
    if (pkg) {
      entities.push({ name: pkg[1], kind: 'module', lineStart: i + 1, lineEnd: i + 1, language });
      relationships.push({ srcName: fileName, dstName: pkg[1], predicate: 'CONTAINS' });
    }

    const imp = PROTO_IMPORT_RE.exec(rawLines[i] ?? '');
    if (imp && imp[1]) {
      relationships.push({
        srcName: fileName,
        dstName: nodePath.basename(imp[1]),
        predicate: 'IMPORTS',
        importRaw: imp[1],
      });
    }

    const rpc = PROTO_RPC_RE.exec(line);
    if (rpc && enclosing) {
      entities.push({ name: rpc[1], kind: 'method', lineStart: i + 1, lineEnd: i + 1, language });
      relationships.push({ srcName: enclosing.name, dstName: rpc[1], predicate: 'CONTAINS' });
      addReference(rpc[1], rpc[2]);
      addReference(rpc[1], rpc[3]);
    } else if (enclosing && enclosing.kind === 'message' && !PROTO_DEF_RE.test(line)) {
      const field = PROTO_FIELD_RE.exec(line);
      if (field && !PROTO_STATEMENT_KEYWORDS.has(field[1])) {
        addReference(enclosing.name, field[2] ?? field[1]);
      }
    }

    const def = PROTO_DEF_RE.exec(line);
    if (def) {
      open.push({
        name: def[2],
        kind: def[1] as OpenDef['kind'],
        lineStart: i + 1,
        depth,
        container: enclosing?.name,
      });
    }

    for (const ch of line) {
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth = Math.max(0, depth - 1);
        // A definition opened at this depth is now complete. Single-line forms
        // (`message Empty {}`) open and close on the same line, which this
        // handles because the push happens before the brace scan.
        while (open.length && open[open.length - 1].depth >= depth) {
          close(open.pop() as OpenDef, i + 1);
        }
      }
    }
  }

  // Unterminated definitions (truncated or malformed file): close at EOF rather
  // than dropping the symbols.
  while (open.length) close(open.pop() as OpenDef, sourceLineCount);

  if (chunks.length === 0) {
    chunks.push({
      name: null,
      chunkKind: 'file_body',
      lineStart: 1,
      lineEnd: Math.max(sourceLineCount, 1),
      startByte: 0,
      endByte: source.length,
      contentHash: crypto.createHash('sha256').update(source).digest('hex'),
      language,
    });
  }

  return { filePath, language, entities, chunks, relationships, fileRole };
}

// ---------------------------------------------------------------------------
// Rust: cfg macro unwrapping
// ---------------------------------------------------------------------------

/**
 * Blanks out feature-gating macro wrappers in Rust source so that the items
 * inside become visible to tree-sitter as top-level declarations.
 *
 * Replaces `cfg_rt! { ... }` (and similar) with the body contents in-place,
 * preserving every character position and line number so that entity line
 * numbers remain accurate.
 */
// Pre-compiled for blanking macro headers (preserves newlines, replaces all else with space)
const _blankNonNewline = /[^\n]/g;

function unwrapRustCfgMacros(source: string): string {
  const re = /\bcfg_(?:rt_multi_thread|not_rt|rt|io|time|sync|net|fs|process|signal)!\s*\{/g;
  // Collect edit regions before mutating anything
  const edits: Array<[number, number, number]> = []; // [macroStart, openBrace, closeBrace]
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const openBrace = m.index + m[0].length - 1;
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < source.length; i++) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') {
        if (--depth === 0) { closeBrace = i; break; }
      }
    }
    if (closeBrace !== -1) edits.push([m.index, openBrace, closeBrace]);
  }
  if (edits.length === 0) return source;

  // Build result from slices — avoids O(n) split('') allocation of N small string objects
  const parts: string[] = [];
  let pos = 0;
  for (const [macroStart, openBrace, closeBrace] of edits) {
    if (macroStart > pos) parts.push(source.slice(pos, macroStart));
    // Blank macro name + opening brace (preserve newlines)
    parts.push(source.slice(macroStart, openBrace + 1).replace(_blankNonNewline, ' '));
    pos = openBrace + 1;
    // Keep everything inside the braces unchanged
    if (closeBrace > pos) parts.push(source.slice(pos, closeBrace));
    // Blank closing brace
    parts.push(' ');
    pos = closeBrace + 1;
  }
  if (pos < source.length) parts.push(source.slice(pos));
  return parts.join('');
}

/**
 * Blanks out CUDA kernel-launch configurations (`<<<grid, block>>>`) so that
 * tree-sitter-cpp sees an ordinary call expression.
 *
 * The launch syntax is not valid C++: the grammar fails on it and, worse,
 * recovers by dropping the whole call — so the edge from host code to the
 * kernel it launches is lost, which is the one edge worth having in a CUDA
 * file. Blanking the config in-place (preserving every character position and
 * newline, as with the Rust macro unwrapper above) turns `k<<<a,b>>>(x)` into
 * `k        (x)`, which parses cleanly and yields the call.
 *
 * Hand-scanned rather than pattern-matched. The natural regex
 * (`/<<<[^;]*?>>>(?=\s*\()/g`) is quadratic on `<`-heavy input — a file of
 * 16k `<` took 67ms and grew 4x per doubling — and ingest input is an
 * arbitrary repository, so that is a denial-of-service vector, not a
 * micro-optimisation. This scanner never revisits a character: each failed
 * search advances the cursor past the region it just rejected.
 *
 * A launch config is always followed immediately by the argument list, so
 * requiring `(` after the closing `>>>` is what keeps this off ordinary C++ —
 * nested templates (`vector<vector<vector<int>>>`), shift operators and
 * `"<<<HEAD>>>"` in a string literal are all left alone. Stopping the search
 * at `;` keeps a stray `<<<` in a comment from reaching a later `>>>`.
 */
const _isSpace = (ch: string) => ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r';

function blankCudaLaunchConfigs(source: string): string {
  if (!source.includes('<<<')) return source;

  const out: string[] = [];
  let copiedTo = 0;
  let cursor = 0;

  while (cursor < source.length) {
    const open = source.indexOf('<<<', cursor);
    if (open === -1) break;

    // Find the closing `>>>`, giving up at `;` — a launch config never spans a
    // statement boundary.
    let scan = open + 3;
    while (scan < source.length && source[scan] !== ';' && !source.startsWith('>>>', scan)) {
      scan += 1;
    }

    if (!source.startsWith('>>>', scan)) {
      // Hit `;` or end of file. No `<<<` inside the region just scanned can
      // reach a closing `>>>` either, so skip the whole thing.
      cursor = scan + 1;
      continue;
    }

    const close = scan + 3;
    let afterConfig = close;
    while (afterConfig < source.length && _isSpace(source[afterConfig])) afterConfig += 1;

    if (source[afterConfig] !== '(') {
      // A `>>>` that is not a launch — e.g. closing nested templates. Resume
      // after it; the region behind us cannot match.
      cursor = close;
      continue;
    }

    out.push(source.slice(copiedTo, open));
    out.push(source.slice(open, close).replace(_blankNonNewline, ' '));
    copiedTo = close;
    cursor = close;
  }

  if (copiedTo === 0) return source;
  out.push(source.slice(copiedTo));
  return out.join('');
}

// ---------------------------------------------------------------------------
// Main parse function
// ---------------------------------------------------------------------------

interface PhpNamespaceSpan {
  startIndex: number;
  namespace: string;
}

interface PhpNamespaces {
  /** Unbraced `namespace X;` declarations, ascending by start offset. */
  spans: PhpNamespaceSpan[];
  /** Every top-level `namespace` declaration, braced or not. */
  blocks: number;
}

/**
 * The file's namespace structure: start offsets of every unbraced
 * `namespace X;` at top level (ascending), plus how many namespaces the file
 * declares in total.
 *
 * Built once per parse. Doing the span scan per definition instead made the
 * file cost O(definitions x top-level nodes): a valid 890 KB PSR-12 file with
 * ~16k functions took ~197s, against ~355ms without it. Both results come off
 * that single walk on purpose — reading `namedChildren` a second time pays the
 * whole node-wrapper materialization cost again, which is the dominant term.
 *
 * A braced `namespace X { ... }` scopes by containment rather than position, so
 * it is handled by the ancestor walk in {@link phpNamespaceForNode} and is
 * excluded from `spans` — but it still counts towards `blocks`.
 */
function collectPhpNamespaces(rootNode: any): PhpNamespaces {
  const spans: PhpNamespaceSpan[] = [];
  let blocks = 0;
  // `namedChildren` materializes the list in a single walk; indexing
  // `namedChild(i)` in a loop is what made the original scan expensive.
  for (const child of rootNode.namedChildren ?? []) {
    if (!child || child.type !== 'namespace_definition') continue;
    blocks++;
    if (child.childForFieldName?.('body')) continue;
    spans.push({
      startIndex: child.startIndex,
      namespace: child.childForFieldName?.('name')?.text?.replace(/\s+/g, '') ?? '',
    });
  }
  return { spans, blocks };
}

function phpNamespaceForNode(node: any, spans: PhpNamespaceSpan[]): string | undefined {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === 'namespace_definition') {
      return current.childForFieldName?.('name')?.text?.replace(/\s+/g, '') ?? '';
    }
  }

  // The last unbraced declaration starting before this node wins.
  let low = 0;
  let high = spans.length - 1;
  let active: string | undefined;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (spans[mid].startIndex < node.startIndex) {
      active = spans[mid].namespace;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return active;
}

/** Default per-file parse budget in ms, overridable with IX_PARSE_BUDGET_MS. */
export const DEFAULT_PARSE_BUDGET_MS = 10_000;

/** The per-file budget: IX_PARSE_BUDGET_MS if it is a non-negative number, else the default. 0 = none. */
export function parseBudgetMs(): number {
  const raw = process.env.IX_PARSE_BUDGET_MS;
  const n = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_PARSE_BUDGET_MS;
}

/** Thrown inside `parseFile` when a file runs past its budget; never escapes it. */
class ParseBudgetExceeded extends Error {}

export interface ParseFileOptions {
  /** Give up on the file after this many ms. Defaults to `parseBudgetMs()`; 0 turns the budget off. */
  budgetMs?: number;
  /**
   * Called when a supported file does not parse, before `parseFile` returns
   * null: `timeout` when it ran past the budget, `error` for anything else.
   * Not called for a file no grammar handles.
   */
  onFailure?: (failure: { reason: 'timeout' | 'error'; message: string }) => void;
}

export function parseFile(filePath: string, source: string, opts: ParseFileOptions = {}): FileParseResult | null {
  const language = detectLanguageForSource(filePath, source);
  if (!language) return null;
  const handParser = HAND_PARSERS[language];
  if (handParser) return handParser(filePath, source);

  // TypeScript TSX uses a separate grammar
  const isTsx = filePath.endsWith('.tsx');
  const grammar = isTsx ? TypeScript.tsx : GRAMMAR_MAP[language];
  if (!grammar) return null;

  const queries = LANGUAGE_QUERIES[language];
  if (!queries) return null;

  const budgetMs = opts.budgetMs ?? parseBudgetMs();
  const deadline = budgetMs > 0 ? performance.now() + budgetMs : Number.POSITIVE_INFINITY;
  let budgetTicks = 0;
  /**
   * Called once per match in both passes. The tree-sitter parse and query run
   * in native code and cannot be interrupted, but the passes over the matches
   * are where a file can go quadratic, and a file that does must not hold a
   * parse worker for minutes. The worker pool has a backstop for the rest.
   */
  const checkBudget = (): void => {
    if ((++budgetTicks & 63) === 0 && performance.now() > deadline) {
      throw new ParseBudgetExceeded(`parse budget of ${budgetMs} ms exceeded`);
    }
  };

  try {
    const parser = getParser();
    if (grammar !== _currentGrammar) {
      parser.setLanguage(grammar);
      _currentGrammar = grammar;
    }
    // tree-sitter-java cannot parse array-type annotations on varargs params
    // (e.g. `@Nullable Object @Nullable ... args`). The second annotation causes
    // error recovery to truncate the enclosing class_declaration, orphaning all
    // subsequent methods. Strip any @Annotation immediately before `...` in-memory
    // so the class body parses correctly. Blanked with spaces, not deleted, so
    // every later byte offset and column still matches the file on disk.
    let parseSource = language === SupportedLanguages.Java
      ? source.replace(/@\w+\s*(?=\.\.\.)/g, m => ' '.repeat(m.length))
      : source;

    // Rust: unwrap feature-gating macros (cfg_rt! { ... }, cfg_io! { ... }, etc.)
    // These macros are transparent pass-throughs — their bodies contain normal items
    // that tree-sitter cannot see because they are parsed as raw token_tree nodes.
    // We blank out the macro call and matching closing brace in-place (preserving
    // character positions and line numbers) so the inner items become top-level.
    if (language === SupportedLanguages.Rust) {
      parseSource = unwrapRustCfgMacros(parseSource);
    }

    // CUDA: neutralise kernel-launch configs so the host -> kernel call survives.
    // Gated on the extension rather than the language so .cpp/.hpp parsing stays
    // byte-identical.
    if (filePath.endsWith('.cu') || filePath.endsWith('.cuh')) {
      parseSource = blankCudaLaunchConfigs(parseSource);
    }
    const parse = (text: string): any => parser.parse(text, undefined, { bufferSize: text.length + 1 });
    const parseStart = performance.now();
    const tree = parse(parseSource);
    const cacheKey = isTsx ? 'tsx' as const : language;
    const query = getCachedQuery(cacheKey, grammar, queries);
    let matches: any[] = language === SupportedLanguages.CSharp ? [] : query.matches(tree.rootNode);

    // C#: the grammar skips every `#elif` and `#else` branch.
    let conditional: ConditionalReading | undefined;
    if (language === SupportedLanguages.CSharp) {
      // Each parse costs about what the first one did. Stop at half the
      // budget: a file with some branches unread is better than no file.
      const parseMs = performance.now() - parseStart;
      const hasTime = (): boolean => performance.now() + parseMs < deadline - budgetMs / 2;
      conditional = readConditionalCode(
        parseSource, tree.rootNode, text => parse(text).rootNode,
        (root, span) => query.matches(root, span && { startIndex: span.start, endIndex: span.end }), hasTime);
      // The main parse comes first: where a branch declares the same thing, the
      // graph keeps the first, and only the main one spans the shared code.
      matches = conditional.matches;
    }

    // Pre-partition matches so each pass only iterates its relevant subset.
    // Pass 1: definitions, heritage, and language-specific type hints.
    // Pass 2: imports, calls, type references.
    // Without this, every definition match does 5 useless find() calls in pass 2,
    // and every call match does 4 useless find() calls in pass 1.
    const pass1Matches: any[] = [];
    const pass2Matches: any[] = [];
    for (const m of matches) {
      let isPass1 = false;
      for (const c of m.captures) {
        const n = c.name;
        if (n.startsWith('definition.') || n.startsWith('heritage.') ||
            n === '_typed_param_scope' || n === '_assign_scope' || n === '_typed_var_scope' ||
            n === '_go_param_scope') {
          isPass1 = true;
          break;
        }
      }
      (isPass1 ? pass1Matches : pass2Matches).push(m);
    }

    const fileName = nodePath.basename(filePath);
    const sourceLineCount = countSourceLines(source);

    const entities: ParsedEntity[] = [
      { name: fileName, kind: 'file', lineStart: 1, lineEnd: sourceLineCount, language },
    ];
    const chunks: ParsedChunk[] = [];
    const relationships: ParsedRelationship[] = [];
    const pendingChunks: Array<{
      name: string;
      chunkKind: string;
      lineStart: number;
      lineEnd: number;
      startByte: number;
      endByte: number;
      language: SupportedLanguages;
      container?: string;
      identityKey?: string;
    }> = [];

    // Track class ranges for containment: [name, startLine, endLine]
    const classRanges: Array<{ name: string; start: number; end: number }> = [];
    // Names of members extracted with no container (FileParseResult.bareMembers).
    const bareMembers = new Set<string>();
    // PHP class name → the class it `extends`, for `parent::method()`.
    const phpParentClass = new Map<string, string>();
    // class name → the bases it extends. A `super` call is rewritten to the
    // base only when there is exactly one and it is a plain name: with several
    // bases, or a dotted one, the target is not known here.
    const classBases = new Map<string, string[]>();
    const soleBaseAt = (line: number): string | undefined => {
      const enclosingClass = findEnclosing(classRanges, line, '');
      const bases = enclosingClass ? classBases.get(enclosingClass) : undefined;
      return bases?.length === 1 && /^[\w$]+$/.test(bases[0]) ? bases[0] : undefined;
    };
    // Python: key the typed-receiver maps the way the lookup does
    // (findEnclosingDefinition): `Container.name` for a function inside a
    // class, the bare name otherwise. The container is found exactly as for
    // the function's own entity, so a method's receivers are not lost to a
    // key mismatch.
    const pythonScopeKey = (scopeNode: any): string | null => {
      const funcName = scopeNode.childForFieldName?.('name')?.text as string | undefined;
      if (!funcName) return null;
      const className = findEnclosing(classRanges, scopeNode.startPosition.row + 1, funcName);
      return className ? `${className}.${funcName}` : funcName;
    };
    // Track seen calls per enclosing scope to avoid duplicate CALLS edges
    const seenCalls = new Map<string, Set<string>>();
    // Track seen type references per enclosing class/file to avoid duplicate REFERENCES edges
    const seenRefs = new Map<string, Set<string>>();
    // Java: each REFERENCES by `src\0type`, so a static call's reference to its
    // class and a type reference to the same class share one relationship. An
    // overload after the first is its own node, so it is its own `src` here.
    const refRelationships = new Map<string, ParsedRelationship>();
    // Java: `src` names the type `type` only to reach a static member of it
    // (`Gate.matches()`, `Gate.MAX`, `Gate::matches`). The reference is
    // receiver-only: it is written when exactly one class of that name is in
    // scope, so a JDK type writes nothing. That also makes names in
    // TYPE_BUILTINS safe here (a repo's own `List` or `Result`), except the
    // `java.lang` ones, which every file sees without an import.
    const referenceStaticType = (src: string, type: string, srcIdentityKey: string | undefined): void => {
      if (JAVA_LANG_TYPES.has(type) || type.length <= 1) return;
      const refScope = srcIdentityKey ?? src;
      const refKey = `${refScope}\x00${type}`;
      const named = refRelationships.get(refKey);
      if (named) {
        // A type reference in this scope already names it: try the type first.
        if (!named.receiverType) named.receiverType = type;
        return;
      }
      if (!seenRefs.has(refScope)) seenRefs.set(refScope, new Set());
      seenRefs.get(refScope)!.add(type);
      const rel: ParsedRelationship = { srcName: src, ...(srcIdentityKey ? { srcIdentityKey } : {}), dstName: type, predicate: 'REFERENCES', receiverType: type, receiverOnly: true };
      relationships.push(rel);
      refRelationships.set(refKey, rel);
    };
    // Map function name → (param name → declared type) for typed-parameter qualifier substitution
    const paramTypeMap = new Map<string, Map<string, string>>();
    // Python: map function name → (variable name → assigned type) for untyped-param qualifier substitution
    const assignTypeMap = new Map<string, Map<string, string>>();
    // Map enclosing scope → (variable/member name → declared type)
    const declaredTypeMap = new Map<string, Map<string, string>>();
    // PHP heritage as [lookup rank, class, parent as written], for the inherited member walk.
    const phpHeritage: Array<[number, string, string]> = [];
    const phpAbstractMembers = new Set<string>();
    // Import aliases keyed by the in-file alias name (Go explicit aliases, etc.).
    const importAliases: Record<string, string> = {};
    // JS/TS named/default import bindings (local → public symbol) for cross-repo
    // alias resolution. Additive: never alters emitted relationships.
    const isJsTs = language === SupportedLanguages.JavaScript || language === SupportedLanguages.TypeScript;
    const importBindings: ImportBinding[] = [];
    const jsTsImportedLocalNames = new Set<string>();
    const jsTsImportUseHasUnshadowed = new Map<string, boolean>();
    // Per `${scope}\x00${callKey}`, whether every call site folded into that
    // CALLS relationship is a plain identifier call (see ParsedRelationship.bareCall).
    // Only for languages where such a call can never reach a class member.
    const tracksBareCalls = isJsTs || language === SupportedLanguages.Python ||
      language === SupportedLanguages.Rust || language === SupportedLanguages.PHP;
    const jsTsCallBareOnly = new Map<string, boolean>();
    // Same keys: whether every site is a member call that cannot reach a
    // module-level function (ParsedRelationship.memberCall), and whether every
    // site calls a parameter or local (ParsedRelationship.localCallee), and
    // whether every site is one or the other (`validate(); conn.validate()`
    // with `validate` and `conn` both parameters).
    const callMemberOnly = new Map<string, boolean>();
    const callLocalOnly = new Map<string, boolean>();
    const callMemberOrLocal = new Map<string, boolean>();
    const jsTsCallRelationship = new Map<string, ParsedRelationship>();
    // Every CALLS relationship by `${scope}\0${callKey}`, so a typed relationship
    // can join the call relationship of the same name.
    const callRelationships = new Map<string, ParsedRelationship>();
    // Java: per `${scope}\0${callKey}`, whether every call site has a typed receiver.
    const javaTypedSites = new Map<string, boolean>();
    // Java: the argument shape of each call node (a call matches two patterns),
    // and the shapes already on each relationship.
    const javaCallShapes = new Map<number, { key: string; shape: CallShape } | null>();
    const javaShapesSeen = new Map<ParsedRelationship, Set<string>>();
    const javaCallShape = (call: any): { key: string; shape: CallShape } | null => {
      if (call?.type !== 'method_invocation') return null;
      let known = javaCallShapes.get(call.id);
      if (known === undefined) {
        const args = (call.childForFieldName('arguments')?.namedChildren ?? [])
          .filter((arg: any) => arg.type !== 'line_comment' && arg.type !== 'block_comment');
        const argTypes: Array<string | null> = args.map((arg: any) => {
          const type = receiverFacts?.argumentType?.(arg);
          return type ? eraseJavaType(type) || null : null;
        });
        const typed = argTypes.some(type => type !== null);
        known = {
          key: typed ? `${args.length}:${argTypes.map(type => type ?? '').join(',')}` : `${args.length}`,
          shape: { argc: args.length, ...(typed ? { argTypes } : {}) },
        };
        javaCallShapes.set(call.id, known);
      }
      return known;
    };
    const addJavaCallShape = (rel: ParsedRelationship | undefined, call: { key: string; shape: CallShape } | null): void => {
      if (!rel || !call) return;
      let seen = javaShapesSeen.get(rel);
      if (!seen) { seen = new Set(); javaShapesSeen.set(rel, seen); }
      if (seen.has(call.key)) return;
      seen.add(call.key);
      (rel.callShapes ??= []).push(call.shape);
    };
    // JS/TS: helper-literal module paths already emitted (see importVia).
    const jsTsHelperImports = new Set<string>();
    if (isJsTs) {
      for (const match of pass2Matches) {
        const importSource = match.captures.find((c: any) => c.name === 'import.source');
        const stmtNode = match.captures.find((c: any) => c.name === 'import')?.node;
        if (!importSource || !stmtNode) continue;
        const rawSpec = unwrapImportSpecifier(importSource.node.text);
        for (const binding of extractJsImportBindings(stmtNode, rawSpec)) {
          jsTsImportedLocalNames.add(binding.local);
        }
      }
    }
    const jsTsShadowMemo: JsTsShadowMemo = new Map();
    const recordJsTsImportUse = (
      predicate: string,
      srcName: string,
      dstName: string,
      identifierNode: any,
      localName: string,
      namespace: 'value' | 'type' = 'value',
    ): void => {
      if (!isJsTs || !jsTsImportedLocalNames.has(localName)) return;
      const key = `${predicate}\x00${srcName}\x00${dstName}`;
      // Every use is still evaluated: the edge is kept when ANY use is
      // unshadowed, so the check cannot move behind the de-dup. The memo makes
      // each use cost its scope depth rather than the size of its scopes.
      const unshadowed = !isJsTsImportShadowed(identifierNode, localName, namespace, jsTsShadowMemo);
      jsTsImportUseHasUnshadowed.set(key, (jsTsImportUseHasUnshadowed.get(key) ?? false) || unshadowed);
    };

    // Detect the Go package name once (one package_clause per file). Used to
    // package-prefix Go entity qualifiedNames + bare-call dstNames so
    // resolution is deterministic across same-named entities in different
    // packages.
    let goPackage: string | undefined;
    if (language === SupportedLanguages.Go) {
      for (const m of [...pass1Matches, ...pass2Matches]) {
        const cap = m.captures.find((c: any) => c.name === 'package.name');
        if (cap) { goPackage = cap.node.text; break; }
      }
    }

    // Same idea for PHP: collect the file's namespace boundaries once rather
    // than rescanning the top level for every definition.
    const phpNamespaces: PhpNamespaces = language === SupportedLanguages.PHP
      ? collectPhpNamespaces(tree.rootNode)
      : { spans: [], blocks: 0 };

    // TypeScript overloads: `function f(a: string): string;` lines above the
    // implementation are signatures of the same function. They become one
    // entity, spanning the implementation -- or the first signature where there
    // is none (`declare function`, a .d.ts) -- not one entity per line, which
    // gave the function node the span of its first signature.
    const overloadKey = (defNode: any, name: string): string => {
      let scope = defNode.parent;
      while (scope && (scope.type === 'export_statement' || scope.type === 'ambient_declaration')) scope = scope.parent;
      return `${scope?.startIndex ?? -1}:${name}`;
    };
    const implementedOverloads = new Set<string>();
    if (language === SupportedLanguages.TypeScript) {
      for (const match of pass1Matches) {
        const def = match.captures.find((c: any) => c.name === 'definition.function')?.node;
        const name = match.captures.find((c: any) => c.name === 'name')?.node.text;
        if (def && name && (def.type === 'function_declaration' || def.type === 'generator_function_declaration')) {
          implementedOverloads.add(overloadKey(def, name));
        }
      }
    }
    const seenSignatures = new Set<string>();
    // Java: `Container.name` → the erased parameter signature of its first
    // declaration in this file, which is the one that keeps the bare key.
    const javaFirstSignature = new Map<string, string>();
    // Java: `Container.name` → the distinct signatures of its method
    // declarations, in order (FileParseResult.overloads).
    const javaSignatures = new Map<string, string[]>();
    // The entity of that first declaration, when it is a method. A first
    // constructor is merged into its class node and is not recorded.
    const javaFirstMethod = new Map<string, ParsedEntity>();

    // --- First pass: collect definitions ---
    for (const match of pass1Matches) {
      checkBudget();
      // Definition captures: name + definition.*
      const defCapture = match.captures.find((c: any) =>
        c.name.startsWith('definition.')
      );
      const nameCapture = match.captures.find((c: any) => c.name === 'name');

      if (defCapture) {
        const kind = DEFINITION_KIND_MAP[defCapture.name] ?? 'function';

        // A module-level `const` bound to a function is already captured by the
        // TS/JS function rules, which run ahead of the const rule. Without this
        // the one declaration arrives twice — once as `function`, once as
        // `constant` — with the same name, file and line range. Only the JS/TS
        // const rules emit `const.value`; every other language's
        // `definition.const` has no such capture and falls straight through.
        if (defCapture.name === 'definition.const') {
          const valueType = match.captures.find((c: any) => c.name === 'const.value')?.node.type;
          if (valueType === 'arrow_function' || valueType === 'function_expression') continue;
          // JS: a class expression is the class rule's (same name and node id).
          if (valueType === 'class' && language === SupportedLanguages.JavaScript) continue;
        }
        const rawName = nameCapture?.node.text
          ?? (defCapture.name === 'definition.constructor' ? 'init' : '');
        // Strip surrounding quotes only for string-keyed definitions (R S3 method
        // names like "print.myClass"). Leave backtick identifiers intact (Scala
        // `type`, R `my fn`): the call/heritage paths don't strip, so stripping
        // here would desync the def name from its call captures.
        let name = nameCapture?.node.type === 'string'
          ? rawName.replace(/^(['"])(.*)\1$/, '$2')
          : rawName;
        if (!name || name.length === 0) continue;

        if (defCapture.node.type === 'function_signature') {
          const key = overloadKey(defCapture.node, name);
          if (implementedOverloads.has(key) || seenSignatures.has(key)) continue;
          seenSignatures.add(key);
        }

        // SAS module entities (DATA/PROC steps, PROC SQL CREATE) need extra
        // shaping so they reflect real data artifacts rather than parser noise.
        if (language === SupportedLanguages.SAS && kind === 'module') {
          if (defCapture.node.type === 'proc_step') {
            // The procedure name (means/sort/freq…) is too generic to be a node.
            // Re-key on the PROC's out= output dataset; drop the step entirely
            // when it produces none (e.g. proc print, proc means with no out=).
            // out= may sit on the header (proc sort out=) OR in a body statement
            // (proc means; output out=x; / proc freq; tables a / out=y;), so fall
            // back to scanning the full step text when the header has none.
            const header = defCapture.node.namedChild(0);
            const headerText = header?.type === 'proc_step_header' ? header.text : defCapture.node.text;
            const outRe = /\bout\s*=\s*([A-Za-z_][\w.]*)/i;
            const outMatch = headerText.match(outRe) ?? defCapture.node.text.match(outRe);
            if (!outMatch) continue;
            name = outMatch[1];
          }
          // Drop side-effect-only sentinels (_null_/_data_/_last_) and unexpanded
          // macro-var names (&ds) — neither denotes a stable dataset identity.
          if (/^_(null|data|last)_$/i.test(name) || name.includes('&')) continue;
        }

        const defNode = defCapture.node;
        // A declaration read from a skipped C# branch may run on into code the
        // branches share. That code belongs to the declaration the file's own
        // parse found, so this one ends with its branch.
        const branch: SkippedBranch | undefined = match.branch;
        // A primary constructor's node is its parameter list, which can be all
        // shared code; then the name says where it is.
        const rangeNode = branch && defNode.startIndex >= branch.end ? nameCapture!.node : defNode;
        const lineStart = Math.max(rangeNode.startPosition.row + 1, branch?.startLine ?? 0);
        const lineEnd = Math.min(rangeNode.endPosition.row + 1, branch?.endLine ?? Infinity);
        const startByte = Math.max(rangeNode.startIndex, branch?.start ?? 0);
        const endByte = Math.min(rangeNode.endIndex, branch?.end ?? Infinity);

        // Containment: file CONTAINS or class CONTAINS.
        // For Go methods the receiver type IS the container — methods are defined
        // outside the struct body so findEnclosing() always returns null for them.
        // The receiver.type capture (emitted by the Go method queries) overrides this.
        // In a skipped C# branch the tree says it: by line, `#else class B {`
        // would sit inside the `#if class A {` it is the alternative to.
        const enclosing = branch
          ? branch.typeAround(defNode, name)
          : findEnclosing(classRanges, lineStart, name);
        const receiverCapture = match.captures.find((c: any) => c.name === 'receiver.type');
        // heritageClassCapture is set by the Go interface method query, where @heritage.class
        // captures the interface name and serves as the container (like receiver.type for structs).
        const heritageClassCapture = match.captures.find((c: any) => c.name === 'heritage.class');
        const effectiveContainer = (receiverCapture && kind === 'method')
          ? receiverCapture.node.text
          : (heritageClassCapture && kind === 'method')
          ? heritageClassCapture.node.text
          : (enclosing ?? undefined);

        // Java overloads share `Container.name`, so they shared one node: the
        // first one's lines, holding every overload's calls (#1139). The first
        // declaration keeps that key, and with it its node id and every
        // cross-file edge to it. A later one with a different signature gets its
        // own identity; one with the same signature (two anonymous classes'
        // `run()`, a duplicate from a parse error) stays merged with the
        // declaration of that signature.
        let identityKey: string | undefined;
        let overloadSignature: string | undefined;
        let firstOfKey: string | undefined;
        if (
          language === SupportedLanguages.Java &&
          (defNode.type === 'method_declaration' || defNode.type === 'constructor_declaration')
        ) {
          const signature = javaErasedSignature(defNode);
          if (signature !== null) {
            const key = effectiveContainer ? `${effectiveContainer}.${name}` : name;
            const first = javaFirstSignature.get(key);
            if (first === undefined) {
              javaFirstSignature.set(key, signature);
              if (defNode.type === 'method_declaration') firstOfKey = key;
            } else if (first !== signature) {
              identityKey = `${key}(${signature})`;
              overloadSignature = signature;
              // The first overload says its signature too, now that it is one.
              const firstMethod = javaFirstMethod.get(key);
              if (firstMethod) firstMethod.overloadSignature = first;
            }
            if (defNode.type === 'method_declaration') {
              const signatures = javaSignatures.get(key);
              if (!signatures) javaSignatures.set(key, [signature]);
              else if (!signatures.includes(signature)) signatures.push(signature);
            }
          }
        }

        const entity: ParsedEntity = {
          name,
          kind,
          lineStart,
          lineEnd,
          language,
          container: effectiveContainer,
          packageScope: goPackage ?? (
            language === SupportedLanguages.PHP
              ? phpNamespaceForNode(defNode, phpNamespaces.spans)
              : undefined
          ),
          ...(identityKey ? { identityKey } : {}),
          ...(overloadSignature !== undefined ? { overloadSignature } : {}),
        };
        entities.push(entity);
        if (firstOfKey !== undefined) javaFirstMethod.set(firstOfKey, entity);

        pendingChunks.push({
          name,
          chunkKind: kind,
          lineStart,
          lineEnd,
          startByte,
          endByte,
          language,
          container: enclosing ?? undefined,
          ...(identityKey ? { identityKey } : {}),
        });

        if (kind === 'class' || kind === 'interface' || kind === 'trait') {
          classRanges.push({ name, start: lineStart, end: lineEnd });
        }
        if (!effectiveContainer && isBareMemberDefinition(defNode, kind)) bareMembers.add(name);
        if (
          language === SupportedLanguages.PHP && effectiveContainer && defNode.type === 'method_declaration' &&
          defNode.namedChildren.some((c: any) => c.type === 'abstract_modifier')
        ) {
          phpAbstractMembers.add(`${effectiveContainer}.${name}`);
        }

        // A Java constructor is named after its class, which `findEnclosing`
        // leaves out, so it has no container: the first one shares the class's
        // key and node. A later overload is a node of its own, and it belongs
        // to the class rather than to whatever encloses the class.
        const containsSrc = identityKey && defNode.type === 'constructor_declaration'
          ? findEnclosing(classRanges, lineStart, '') ?? effectiveContainer
          : effectiveContainer;
        relationships.push({
          srcName: containsSrc ?? fileName,
          dstName: name,
          predicate: 'CONTAINS',
          ...(identityKey ? { dstIdentityKey: identityKey } : {}),
        });
        continue;
      }

      // Heritage: EXTENDS
      const heritageClass = match.captures.find((c: any) =>
        c.name === 'heritage.class'
      );
      const heritageExtends = match.captures.find((c: any) =>
        c.name === 'heritage.extends' || c.name === 'heritage.trait'
      );
      if (heritageClass && heritageExtends) {
        recordJsTsImportUse(
          'EXTENDS',
          heritageClass.node.text,
          heritageExtends.node.text,
          heritageExtends.node,
          heritageExtends.node.text,
        );
        relationships.push({
          srcName: heritageClass.node.text,
          dstName: heritageExtends.node.text,
          predicate: 'EXTENDS',
        });
        if (language === SupportedLanguages.PHP) {
          // PHP looks a method up on the class, then its traits, then its parent.
          phpHeritage.push([heritageExtends.name === 'heritage.trait' ? 0 : 1, heritageClass.node.text, heritageExtends.node.text]);
        }
        if (language === SupportedLanguages.PHP && heritageExtends.name === 'heritage.extends' && heritageExtends.node.type === 'name') {
          phpParentClass.set(heritageClass.node.text, heritageExtends.node.text);
        }
        if (heritageExtends.name === 'heritage.extends') {
          const bases = classBases.get(heritageClass.node.text) ?? [];
          bases.push(heritageExtends.node.text);
          classBases.set(heritageClass.node.text, bases);
        }
        continue;
      }

      // Heritage: an implemented interface. Written as EXTENDS, like a base
      // class: the graph has no IMPLEMENTS predicate (`EDGE_PREDICATES`), and
      // every reader of a type hierarchy walks EXTENDS for both (#1009).
      const heritageImpl = match.captures.find((c: any) =>
        c.name === 'heritage.implements'
      );
      if (heritageClass && heritageImpl) {
        recordJsTsImportUse(
          'EXTENDS',
          heritageClass.node.text,
          heritageImpl.node.text,
          heritageImpl.node,
          heritageImpl.node.text,
          'type',
        );
        relationships.push({
          srcName: heritageClass.node.text,
          dstName: heritageImpl.node.text,
          predicate: 'EXTENDS',
        });
        if (language === SupportedLanguages.PHP) phpHeritage.push([2, heritageClass.node.text, heritageImpl.node.text]);
        continue;
      }

      // Python typed parameters: build paramTypeMap for qualifier substitution in the second pass.
      // Maps function name → (param name → declared type) so that e.g. `query: Query` lets us
      // rewrite `query.filter(...)` → `Query.filter` when building effectiveCallee.
      if (language === SupportedLanguages.Python) {
        const typedParamScope = match.captures.find((c: any) => c.name === '_typed_param_scope');
        const typedParamName = match.captures.find((c: any) => c.name === '_typed_param_name');
        const typedParamType = match.captures.find((c: any) => c.name === '_typed_param_type');
        if (typedParamScope && typedParamName && typedParamType) {
          const scope = pythonScopeKey(typedParamScope.node);
          if (scope) {
            if (!paramTypeMap.has(scope)) paramTypeMap.set(scope, new Map());
            paramTypeMap.get(scope)!.set(typedParamName.node.text, typedParamType.node.text);
          }
          continue;
        }

        // Assignment tracking: x = SomeClass() or x = Model.objects.method()
        const assignScope = match.captures.find((c: any) => c.name === '_assign_scope');
        const assignLhs = match.captures.find((c: any) => c.name === '_assign_lhs');
        const assignRhsType = match.captures.find((c: any) => c.name === '_assign_rhs_type');
        if (assignScope && assignLhs && assignRhsType) {
          // Only track PascalCase RHS names (constructors by convention).
          // Lowercase function calls like `select(...)` or `create_engine(...)` are skipped
          // to avoid cross-module false edges (e.g. orm.query → select.where in SQLAlchemy).
          const rhsName = assignRhsType.node.text;
          if (/^[A-Z]/.test(rhsName)) {
            const scope = pythonScopeKey(assignScope.node);
            if (scope) {
              if (!assignTypeMap.has(scope)) assignTypeMap.set(scope, new Map());
              assignTypeMap.get(scope)!.set(assignLhs.node.text, rhsName);
            }
          }
          continue;
        }
      }

      // PHP typed parameters: map the receiver variable to its declared class or
      // interface so member calls can target Class.method instead of a bare method.
      if (language === SupportedLanguages.PHP) {
        const typedParamScope = match.captures.find((c: any) => c.name === '_typed_param_scope');
        const typedParamName = match.captures.find((c: any) => c.name === '_typed_param_name');
        const typedParamType = match.captures.find((c: any) => c.name === '_typed_param_type');
        if (typedParamScope && typedParamName && typedParamType) {
          const line = typedParamScope.node.startPosition.row + 1;
          const methodName = typedParamScope.node.childForFieldName?.('name')?.text as string | undefined;
          const className = findEnclosing(classRanges, line, '');
          const scope = methodName ? (className ? `${className}.${methodName}` : methodName) : null;
          if (scope) {
            if (!paramTypeMap.has(scope)) paramTypeMap.set(scope, new Map());
            paramTypeMap.get(scope)!.set(typedParamName.node.text, typedParamType.node.text);
          }
          continue;
        }
      }

      // Go typed parameters: build paramTypeMap so method calls on
      // parameters (incl. receivers) resolve to the parameter's declared
      // type. e.g. `func (s *Scheme) F(opts *Options) { opts.Run() }`
      // records s → Scheme, opts → Options so `opts.Run()` becomes
      // `Options.Run` instead of bare `Run` (which is ambiguous across
      // 100+ same-named methods in a large monorepo).
      //
      // For method_declarations, the paramTypeMap key MUST include the
      // receiver type (i.e. `Container.method`) because that's what
      // findEnclosingDefinition returns at call-resolution time. Without
      // this, lookups for callers inside methods miss.
      if (language === SupportedLanguages.Go) {
        const goParamScope = match.captures.find((c: any) => c.name === '_go_param_scope');
        const goParamName = match.captures.find((c: any) => c.name === '_go_param_name');
        const goParamType = match.captures.find((c: any) => c.name === '_go_param_type');
        if (goParamScope && goParamName && goParamType) {
          const scopeNode = goParamScope.node;
          const baseName = scopeNode.childForFieldName?.('name')?.text as string | undefined;
          if (baseName) {
            let key = baseName;
            if (scopeNode.type === 'method_declaration') {
              const recvList = scopeNode.childForFieldName('receiver');
              const recvDecl = recvList?.firstNamedChild;
              const recvType = recvDecl?.childForFieldName('type');
              let container: string | undefined;
              if (recvType?.type === 'type_identifier') {
                container = recvType.text;
              } else if (recvType?.type === 'pointer_type') {
                const inner = recvType.firstNamedChild;
                if (inner?.type === 'type_identifier') container = inner.text;
              }
              if (container) key = `${container}.${baseName}`;
            }
            if (!paramTypeMap.has(key)) paramTypeMap.set(key, new Map());
            paramTypeMap.get(key)!.set(goParamName.node.text, goParamType.node.text);
          }
          continue;
        }
      }

      // Typed declarations: capture local vars, parameters, and fields so that
      // member calls like current->Get(...) can be rewritten to Version.Get.
      if (
        language === SupportedLanguages.C ||
        language === SupportedLanguages.CPlusPlus ||
        language === SupportedLanguages.PHP
      ) {
        const typedVarScope = match.captures.find((c: any) => c.name === '_typed_var_scope');
        const typedVarName = match.captures.find((c: any) => c.name === '_typed_var_name');
        const typedVarType = match.captures.find((c: any) => c.name === '_typed_var_type');
        if (typedVarScope && typedVarName && typedVarType) {
          const line = typedVarScope.node.startPosition.row + 1;
          const scope = language === SupportedLanguages.PHP
            ? findEnclosing(classRanges, line, '') ?? fileName
            : findEnclosingDefinition(entities, line)
              ?? findEnclosing(classRanges, line, '')
              ?? fileName;
          if (!declaredTypeMap.has(scope)) declaredTypeMap.set(scope, new Map());
          declaredTypeMap.get(scope)!.set(typedVarName.node.text, typedVarType.node.text);
          continue;
        }
      }
    }

    const receiverFacts = [SupportedLanguages.Scala, SupportedLanguages.TypeScript, SupportedLanguages.Go, SupportedLanguages.Java].includes(language)
      ? collectReceiverFacts(tree.rootNode, language, checkBudget) : undefined;
    // Which calls a parameter, a local or `this` / `self` pins down (#1020).
    const callSiteFacts = isJsTs || language === SupportedLanguages.Python
      ? collectCallSiteScopes(tree.rootNode, language === SupportedLanguages.Python, checkBudget) : undefined;
    const callSiteScopes = callSiteFacts?.sites;
    const superCallSites = callSiteFacts?.superCalls;

    // --- Second pass: calls and imports ---
    for (const match of pass2Matches) {
      checkBudget();
      // Full import statement captures (Scala: reconstructs dotted package paths)
      const importStmt = match.captures.find((c: any) => c.name === 'import.stmt');
      if (importStmt) {
        const raw = importStmt.node.text.replace(/^import\s+/, '').trim();
        const line = importStmt.node.startPosition.row + 1;
        if (raw.endsWith('._')) {
          // Wildcard: "ix.memory.model._" → package path "ix.memory.model"
          const pkgPath = raw.slice(0, -2);
          entities.push({ name: pkgPath, kind: 'module', lineStart: line, lineEnd: line, language });
          relationships.push({ srcName: fileName, dstName: pkgPath, predicate: 'IMPORTS' });
        } else {
          const braceIdx = raw.lastIndexOf('.{');
          if (braceIdx !== -1) {
            // Selective: "ix.memory.model.{NodeKind, GraphNode}"
            const prefix = raw.slice(0, braceIdx);
            const names = raw.slice(braceIdx + 2, -1).split(',').map((s: string) => s.trim()).filter(Boolean);
            for (const name of names) {
              const dstName = `${prefix}.${name}`;
              entities.push({ name: dstName, kind: 'module', lineStart: line, lineEnd: line, language });
              relationships.push({ srcName: fileName, dstName, predicate: 'IMPORTS' });
            }
          } else {
            // Simple: "ix.memory.model.NodeKind"
            entities.push({ name: raw, kind: 'module', lineStart: line, lineEnd: line, language });
            relationships.push({ srcName: fileName, dstName: raw, predicate: 'IMPORTS' });
          }
        }
        continue;
      }

      // PHP grouped use: `use Vendor\Package\{A, B};` (also `use function` /
      // `use const`). Each member is its own namespace_use_clause under the
      // group; the shared prefix arrives via @import.prefix. The clause's FIRST
      // name child is the imported symbol (a second one is an `as` alias and
      // must never become an import), so rebuild the FQCN from prefix + first
      // name, matching the single-clause form's modName/importRaw shape.
      const phpGroupPrefix = match.captures.find((c: any) => c.name === 'import.prefix')?.node.text;
      const phpGroupClauses = match.captures.filter((c: any) => c.name === 'import.clause');
      if (language === SupportedLanguages.PHP && phpGroupClauses.length > 0) {
        const importNode = match.captures.find((c: any) => c.name === 'import')?.node;
        const groupImportText = importNode?.text ?? '';
        const groupImportKind = /^use\s+function\b/i.test(groupImportText)
          ? 'function' as const
          : /^use\s+const\b/i.test(groupImportText)
            ? 'const' as const
            : undefined;
        for (const clause of phpGroupClauses) {
          const aliasNode = clause.node.childForFieldName?.('alias');
          const firstName = clause.node.namedChildren.find((c: any) =>
            (c.type === 'qualified_name' || c.type === 'name') && c.startIndex !== aliasNode?.startIndex,
          );
          if (!firstName) continue;
          const clauseText = clause.node.text ?? '';
          const importKind = groupImportKind
            ?? (/^function\b/i.test(clauseText)
              ? 'function' as const
              : /^const\b/i.test(clauseText)
                ? 'const' as const
                : undefined);
          const fqcn = phpGroupPrefix ? `${phpGroupPrefix}\\${firstName.text}` : firstName.text;
          const modName = normalizeCapturedImport(fqcn, language);
          const importRaw = unwrapImportSpecifier(fqcn);
          const importLocal = phpUseClauseAlias(clause.node);
          entities.push({ name: modName, kind: 'module', lineStart: firstName.startPosition.row + 1, lineEnd: firstName.startPosition.row + 1, language });
          relationships.push({
            srcName: fileName,
            dstName: modName,
            predicate: 'IMPORTS',
            importRaw,
            ...(importKind ? { importKind } : {}),
            ...(phpNamespaces.blocks > 1 ? { importScope: trimPhpNamespace(phpNamespaceForNode(clause.node, phpNamespaces.spans)).toLowerCase() } : {}),
            ...(importLocal ? { importAliased: true, importLocal } : {}),
          });
        }
        continue;
      }

      // Import captures (JS/TS/Python path-based)
      const importSource = match.captures.find((c: any) => c.name === 'import.source');
      if (importSource) {
        // JS/TS: pull per-specifier bindings off the whole import_statement node
        // (@import). Additive — leaves the IMPORTS/CALLS relationships untouched.
        if (isJsTs) {
          const stmtNode = match.captures.find((c: any) => c.name === 'import')?.node;
          if (stmtNode) {
            const rawSpec = unwrapImportSpecifier(importSource.node.text);
            for (const b of extractJsImportBindings(stmtNode, rawSpec)) importBindings.push(b);
            const namespaceAlias = jsTsNamespaceAlias(stmtNode);
            if (namespaceAlias) importAliases[namespaceAlias] = rawSpec;
          }
        }
        // Grouped alias `alias MyApp.{User, Repo}`: each member alias is captured bare
        // ("User"); the prefix alias ("MyApp") comes through @import.prefix so we can
        // rebuild the full module name "MyApp.User", matching the single-alias form.
        const importPrefix = match.captures.find((c: any) => c.name === 'import.prefix')?.node.text;
        let modName = normalizeCapturedImport(importSource.node.text, language);
        if (importPrefix) modName = `${importPrefix}.${modName}`;
        const importAlias = match.captures.find((c: any) => c.name === 'import.alias')?.node.text;
        if (importAlias && modName && importAlias !== '.' && importAlias !== '_') {
          importAliases[importAlias] = modName;
        }
        // Elixir: `alias MyApp.Repo` (and grouped `alias MyApp.{Repo, ...}`) implicitly
        // bind the last segment as a short name. No @import.alias capture exists, so
        // derive it here — this is what lets Tier-1b resolution translate e.g.
        // 'Repo.insert' → 'MyApp.Repo.insert', including through grouped aliases.
        if (!importAlias && language === SupportedLanguages.Elixir && modName.includes('.')) {
          const directive = match.captures.find((c: any) =>
            c.name === '_directive' || c.name === '_alias_group')?.node.text;
          if (directive === 'alias') {
            importAliases[modName.split('.').pop()!] = modName;
          }
        }
        if (modName.length > 0 && modName !== '*') {
          // Preserve the raw specifier (./core vs @nestjs/core) for the multi-repo
          // dependency gate; modName remains the flattened stem used everywhere else.
          const importRaw = unwrapImportSpecifier(importSource.node.text);
          const importNode = match.captures.find((c: any) => c.name === 'import')?.node;
          const phpImportText = language === SupportedLanguages.PHP ? importNode?.text ?? '' : '';
          const importKind = language === SupportedLanguages.PHP
            ? /^use\s+function\b/i.test(phpImportText)
              ? 'function' as const
              : /^use\s+const\b/i.test(phpImportText)
                ? 'const' as const
                : undefined
            : undefined;
          // Alias detection is per *clause*, not per statement. `use A\B, C\D as E;`
          // is one declaration with two clauses, so testing the statement text
          // flagged the un-aliased clause too and silently disabled FQCN
          // resolution for it. Reading the node also drops an unanchored
          // /\s+as\s+/ over repo-controlled text, which backtracks quadratically.
          const phpUseClause = importSource.node.parent;
          const phpImportAliased = language === SupportedLanguages.PHP
            && phpUseClause?.type === 'namespace_use_clause'
            && phpUseClause.namedChildCount > 1;
          const phpImportLocal = phpImportAliased ? phpUseClauseAlias(phpUseClause) : undefined;
          entities.push({ name: modName, kind: 'module', lineStart: importSource.node.startPosition.row + 1, lineEnd: importSource.node.startPosition.row + 1, language });
          relationships.push({
            srcName: fileName,
            dstName: modName,
            predicate: 'IMPORTS',
            importRaw,
            ...(importKind ? { importKind } : {}),
            ...(language === SupportedLanguages.PHP && phpNamespaces.blocks > 1 ? { importScope: trimPhpNamespace(phpNamespaceForNode(importNode ?? importSource.node, phpNamespaces.spans)).toLowerCase() } : {}),
            ...(phpImportAliased || (language === SupportedLanguages.Python && importAlias) ? { importAliased: true } : {}),
            ...(phpImportLocal ? { importLocal: phpImportLocal } : {}),
          });
        }
        continue;
      }

      // Import name captures (e.g. from . import utils — the symbol name, not the module path)
      const importName = match.captures.find((c: any) => c.name === 'import.name');
      if (importName) {
        const name = importName.node.text;
        if (name && name !== '*' && name.length > 1) {
          const rawModule = match.captures.find((c: any) => c.name === 'import.module')?.node.text;
          if (language === SupportedLanguages.Python && rawModule) {
            const local = match.captures.find((c: any) => c.name === 'import.local')?.node.text ?? name;
            const dotsOnly = /^\.+$/.test(rawModule);
            const pkg = dotsOnly ? `${rawModule}${name}` : rawModule;
            importBindings.push({ pkg, local, imported: name });
            if (dotsOnly) {
              entities.push({ name, kind: 'module', lineStart: importName.node.startPosition.row + 1, lineEnd: importName.node.startPosition.row + 1, language });
              relationships.push({ srcName: fileName, dstName: name, predicate: 'IMPORTS', importRaw: pkg });
              continue;
            }
          }
          entities.push({ name, kind: 'module', lineStart: importName.node.startPosition.row + 1, lineEnd: importName.node.startPosition.row + 1, language });
          relationships.push({ srcName: fileName, dstName: name, predicate: 'IMPORTS' });
        }
        continue;
      }

      // Call captures
      const callName = match.captures.find((c: any) => c.name === 'call.name');
      if (callName) {
        const callee = callName.node.text;
        // JavaScript `require("./x")` is already an IMPORTS edge via its own query.
        if (isJsTs && !(language === SupportedLanguages.JavaScript && callee === 'require')) {
          const helperImport = jsTsHelperImportSpecifier(match.captures.find((c: any) => c.name === 'call')?.node);
          if (helperImport && !jsTsHelperImports.has(helperImport)) {
            jsTsHelperImports.add(helperImport);
            relationships.push({
              srcName: fileName,
              dstName: normalizeCapturedImport(helperImport, language),
              predicate: 'IMPORTS',
              importRaw: helperImport,
              importVia: 'helper',
            });
          }
        }
        if (!callee || callee.length <= 1) continue;
        const phpCallKind = language === SupportedLanguages.PHP
          ? callName.node.parent?.type === 'object_creation_expression'
            ? 'constructor' as const
            : callName.node.parent?.type === 'member_call_expression' ||
                callName.node.parent?.type === 'nullsafe_member_call_expression'
              ? 'member' as const
              : callName.node.parent?.type === 'scoped_call_expression'
                ? 'static' as const
                : 'function' as const
          : undefined;

        // If a _qualifier capture is present (field_expression / stable_identifier
        // patterns like NodeKind.Decision, or Python attribute calls like
        // Session.execute), emit the fully qualified name so that resolution can use
        // the qualifier to break ties between same-named symbols in different files.
        // BUILTINS filtering is skipped for attribute calls: method names like
        // `filter` or `map` are Python builtins when called bare, but are valid
        // user-defined method calls when invoked as `query.filter(...)`.
        const qualifierCapture = match.captures.find((c: any) => c.name === '_qualifier');
        // R package-qualified calls (pkg::func) carry a distinct @_namespace
        // capture so the dstName can keep the :: separator (vs a plain dotted name).
        const namespaceCapture = match.captures.find((c: any) => c.name === '_namespace');
        // A member call whose receiver has a lexically inferred type or factory
        // also gets a typed relationship (below). The call's own relationship is
        // unchanged, so inference only ever adds edges.
        const callCapture = receiverFacts ? match.captures.find((c: any) => c.name === 'call') : undefined;
        const typedReceiver = callCapture ? callReceiver(callName.node, receiverFacts!, callCapture.node) : undefined;
        // A builtin-named call is still dropped; only its typed relationship stays.
        // Only a bare call can mean the file's own binding: `console.log()` / `gzip.open()` capture the same name.
        const bareJsTs = isJsTs && callName.node.type === 'identifier';
        const barePython = language === SupportedLanguages.Python &&
          callName.node.type === 'identifier' && callName.node.parent?.type !== 'attribute';
        const builtinCall = builtinsForLanguage(language).has(callee) && !qualifierCapture && !namespaceCapture &&
          !(bareJsTs && (jsTsImportedLocalNames.has(callee) || isJsTsImportShadowed(callName.node, callee, 'value', jsTsShadowMemo))) &&
          !(barePython && pythonNameBound(callName.node, callee, jsTsShadowMemo));
        if (builtinCall && !typedReceiver) continue;

        // For Python: skip calls that are decorator applications.
        // When a method is decorated (e.g. @util.deprecated(...)), the call sits at the
        // class-body line before the def, so findEnclosingDefinition misses the method and
        // the caller falls back to the enclosing class — producing false edges like
        // Table → deprecated.  Decorator application is not an architectural CALLS edge.
        if (language === SupportedLanguages.Python) {
          let isDecoratorCall = false;
          let anc = callName.node.parent;
          while (anc) {
            if (anc.type === 'decorator') { isDecoratorCall = true; break; }
            if (anc.type === 'module' || anc.type === 'function_definition' || anc.type === 'class_definition') break;
            anc = anc.parent;
          }
          if (isDecoratorCall) continue;
        }

        // Elixir: skip the function-name node inside def/defp/defmacro(p) argument lists.
        // `def foo(args)` parses as call{target:def, args:[call{target:foo, args:[...]}]}.
        // callName.node is the identifier `foo`; its parent is the inner call node,
        // whose parent is `arguments`, whose parent is the outer def* call.
        // Without this, the inner call{target:foo} would emit a `foo CALLS foo` self-edge.
        if (language === SupportedLanguages.Elixir) {
          const innerCall = callName.node.parent;
          let argsNode = innerCall?.parent;
          if (argsNode?.type === 'binary_operator') {
            argsNode = argsNode.parent;           // walk up through when-guard
          }
          if (argsNode?.type === 'arguments') {
            const defCall = argsNode.parent;
            if (defCall?.type === 'call') {
              const defTarget = defCall.childForFieldName?.('target');
              if (defTarget && /^(def|defp|defmacro|defmacrop)$/.test(defTarget.text)) {
                continue;
              }
            }
          }
        }

        // Find enclosing function/method for the call; fall back to enclosing class
        // (e.g. calls in val/lazy val body at class level) before falling back to file.
        const callLine = callName.node.startPosition.row + 1;
        const callerEntity = match.branch ? null : enclosingDefinitionEntity(entities, callLine);
        const caller = (match.branch
          ? match.branch.memberAround(callName.node) ?? match.branch.typeAround(callName.node, '')
          : (callerEntity ? qualifiedKey(callerEntity) : null) ?? findEnclosing(classRanges, callLine, ''))
          ?? fileName;
        // What the call is attributed to in the graph. `caller` stays the
        // resolution key every overload shares; a later Java overload is its
        // own node, so its calls are de-duplicated and emitted under its own
        // identity rather than folded into the first overload's.
        const srcIdentity = callerEntity?.identityKey ? { srcIdentityKey: callerEntity.identityKey } : {};

        const scope = callerEntity?.identityKey ?? caller;
        if (!seenCalls.has(scope)) seenCalls.set(scope, new Set());
        const seen = seenCalls.get(scope)!;

        let superCall = false;
        const effectiveCallee = (() => {
          // R package-qualified call (pkg::func / pkg:::func): keep the :: so the
          // patch builder can externalize it under external://<pkg> and split it
          // correctly even for multi-dot members (utils::write.csv).
          if (namespaceCapture) {
            return `${namespaceCapture.node.text}::${callee}`;
          }
          if (!qualifierCapture) {
            // Go: bare-function calls (call.name is an `identifier` — i.e.
            // pattern 1: `Foo()`) resolve to the caller's package, so prepend
            // the package name for deterministic resolution. Method-shaped
            // calls captured by the catch-all (call.name is a
            // `field_identifier` — i.e. `recv.X.Method()`) dispatch on the
            // receiver's type, NOT the caller's package, so leave them bare.
            if (
              language === SupportedLanguages.Go &&
              goPackage &&
              callName.node.type === 'identifier'
            ) {
              return `${goPackage}.${callee}`;
            }
            // Python: if the callee is a local alias for a class, substitute the class name.
            // e.g. engineclass = base.Engine; engineclass(pool, ...) → Engine(pool, ...)
            if (language === SupportedLanguages.Python) {
              const funcName = findEnclosingDefinition(entities, callLine);
              if (funcName) {
                const typeForAssign = assignTypeMap.get(funcName)?.get(callee);
                if (typeForAssign) return typeForAssign;
              }
            }
            return callee;
          }
          let qualifier = qualifierCapture.node.text;
          let phpPropertyOnThis = false;
          let phpReceiverIsSupported = true;
          if (language === SupportedLanguages.PHP) {
            const receiverNode = qualifierCapture.node;
            if (phpCallKind === 'static') {
              // `Foo::bar()` names its class, so the call is `Foo.bar` and never
              // a bare `bar` that matches any method of that name. `self` and
              // `static` are the enclosing class and `parent` is the class it
              // extends. A namespaced name (`\App\Foo::bar()`) or a dynamic
              // scope (`$class::bar()`) keeps the bare name, as an untyped
              // receiver does.
              const enclosingClass = findEnclosing(classRanges, callLine, '');
              const staticClass = receiverNode.type === 'name'
                ? receiverNode.text
                : receiverNode.type !== 'relative_scope' || !enclosingClass
                  ? undefined
                  : receiverNode.text.toLowerCase() === 'parent'
                    ? phpParentClass.get(enclosingClass)
                    : enclosingClass;
              return staticClass ? `${staticClass}.${callee}` : callee;
            }
            if (receiverNode.type === 'variable_name') {
              qualifier = receiverNode.firstNamedChild?.text ?? receiverNode.text.replace(/^\$/, '');
            } else if (receiverNode.type === 'member_access_expression') {
              qualifier = receiverNode.childForFieldName?.('name')?.text ?? receiverNode.text;
              const objectNode = receiverNode.childForFieldName?.('object');
              const objectName = objectNode?.type === 'variable_name'
                ? objectNode.firstNamedChild?.text ?? objectNode.text.replace(/^\$/, '')
                : null;
              phpPropertyOnThis = objectName === 'this';
            } else {
              phpReceiverIsSupported = false;
            }
          }
          if (!phpReceiverIsSupported) return callee;
          // `super.m()` (JS/TS) and `super().m()` (Python) are `m` of the class
          // this one extends. Without a known base the call keeps its bare name.
          if (qualifier === 'super' && (isJsTs || language === SupportedLanguages.Python)) {
            const base = soleBaseAt(callLine);
            if (!base) return callee;
            superCall = true;
            return `${base}.${callee}`;
          }
          // Python: 'self'/'cls' always refers to the enclosing class — substitute it
          // so the edge reads 'Query.filter' instead of 'self.filter', enabling
          // same-file resolution without type inference.
          if (language === SupportedLanguages.Python && (qualifier === 'self' || qualifier === 'cls')) {
            const enclosingClass = findEnclosing(classRanges, callLine, '');
            if (enclosingClass) qualifier = enclosingClass;
          } else if (qualifier === 'this') {
            // JS/TS and PHP: 'this' inside a class method refers to the enclosing class.
            // Substitute so e.g. `this.save()` → `Document.save` instead of `this.save`.
            const enclosingClass = findEnclosing(classRanges, callLine, '');
            if (enclosingClass) qualifier = enclosingClass;
          } else if (language === SupportedLanguages.Rust) {
            if (qualifier === 'Self') {
              // `Self` is the type of the enclosing impl: `Self::fresh()` → `Counter.fresh`.
              const enclosingType = findEnclosing(classRanges, callLine, '') ?? rustImplType(qualifierCapture.node);
              if (enclosingType) qualifier = enclosingType;
            } else if (qualifier.includes('::')) {
              // A longer path keeps every segment (`crate::stats::report()` →
              // `crate.stats.report`), so the resolver can find the module. Not
              // with `::`, which the patch builder reads as an external package.
              qualifier = /^\w+(::\w+)+$/.test(qualifier)
                ? qualifier.replaceAll('::', '.')
                : qualifierCapture.node.childForFieldName?.('name')?.text ?? qualifier.slice(qualifier.lastIndexOf('::') + 2);
            }
          } else if (language === SupportedLanguages.Python) {
            // Typed-parameter substitution: if the qualifier is a param with a declared type,
            // use the type name so e.g. `query.filter(...)` → `Query.filter`.
            // Also check assignTypeMap for variables assigned from constructor/ORM calls.
            const funcName = findEnclosingDefinition(entities, callLine);
            if (funcName) {
              const typeForParam = paramTypeMap.get(funcName)?.get(qualifier);
              const typeForAssign = assignTypeMap.get(funcName)?.get(qualifier);
              if (typeForParam) qualifier = typeForParam;
              else if (typeForAssign) qualifier = typeForAssign;
            }
          } else if (language === SupportedLanguages.Go) {
            // Go: if the qualifier matches a tracked parameter/receiver in the
            // enclosing function, substitute with the parameter's declared
            // type. e.g. `opts.Run()` inside `func F(opts *Options)` → use
            // qualifier "Options" so dstName is "Options.Run", which
            // edge-resolver indexes via the container.name fallback key.
            const funcName = findEnclosingDefinition(entities, callLine);
            if (funcName) {
              const typeForParam = paramTypeMap.get(funcName)?.get(qualifier);
              if (typeForParam) qualifier = typeForParam;
            }
          } else if (language === SupportedLanguages.PHP) {
            const funcName = findEnclosingDefinition(entities, callLine);
            const className = findEnclosing(classRanges, callLine, '');
            const typeForReceiver = phpPropertyOnThis
              ? (className ? declaredTypeMap.get(className)?.get(qualifier) : undefined)
              : (funcName ? paramTypeMap.get(funcName)?.get(qualifier) : undefined);
            if (typeForReceiver) qualifier = typeForReceiver;
            else return callee;
          } else if (language === SupportedLanguages.C || language === SupportedLanguages.CPlusPlus) {
            const funcName = findEnclosingDefinition(entities, callLine) ?? fileName;
            const className = findEnclosing(classRanges, callLine, '')
              ?? (funcName.includes('.') ? funcName.slice(0, funcName.lastIndexOf('.')) : undefined);
            const typeForDecl =
              declaredTypeMap.get(funcName)?.get(qualifier)
              ?? (className ? declaredTypeMap.get(className)?.get(qualifier) : undefined)
              ?? declaredTypeMap.get(fileName)?.get(qualifier);
            if (typeForDecl) qualifier = typeForDecl;
          }
          return `${qualifier}.${callee}`;
        })();

        // `super.m()` / `super().m()` under a class with one known base: the
        // qualifier pattern names the call `<Base>.m`. The bare-name pattern's
        // `m` for the same call can only land on a same-named member of this
        // class (the override itself) or a module function, never on the base,
        // so it is not emitted.
        // (From collectCallSiteScopes, by call node id: reading `.parent` here
        // walks down from the root, quadratic in a long JS/TS call chain.)
        const callNodeId = match.captures.find((c: any) => c.name === 'call')?.node?.id;
        if (!qualifierCapture && callNodeId !== undefined && superCallSites?.has(callNodeId) &&
          soleBaseAt(callLine)) continue;

        if (!builtinCall && !qualifierCapture && !namespaceCapture && effectiveCallee === callee) {
          recordJsTsImportUse('CALLS', caller, effectiveCallee, callName.node, callee);
        }

        const callKey = phpCallKind ? `${phpCallKind}:${effectiveCallee}` : effectiveCallee;
        const bareKey = `${scope}\x00${callKey}`;
        if (!builtinCall && tracksBareCalls) {
          let isBare: boolean;
          if (isJsTs) {
            // `foo()` / `new Foo()`: the JS/TS queries capture the callee as an
            // `identifier` only there; `obj.foo()` captures a property_identifier.
            // (Read from the node's own type: `.parent` walks down from the root
            // in these bindings, which is quadratic in a long call chain.)
            isBare = !qualifierCapture && callName.node.type === 'identifier';
          } else if (language === SupportedLanguages.PHP) {
            // `foo()` is a function_call_expression; a method is only reachable
            // through `$obj->`, `?->`, `Class::` or `new`.
            isBare = phpCallKind === 'function';
          } else if (language === SupportedLanguages.Python) {
            // `foo()` / `f(key=foo)`: an identifier that is not the attribute of
            // `obj.foo()`. A method needs `self.` / `cls.` / `obj.`. A callee
            // rewritten through a local alias (`cls = mod.Engine; cls()`) is not
            // what the call site spelled, so it is left unmarked.
            isBare = !qualifierCapture && effectiveCallee === callee &&
              callName.node.type === 'identifier' && callName.node.parent?.type !== 'attribute';
          } else {
            // Rust: `foo()` / `foo::<T>()`. A method or associated function needs
            // `self.` / `x.` / `Type::`.
            const parentType = callName.node.parent?.type;
            isBare = !qualifierCapture && callName.node.type === 'identifier' &&
              (parentType === 'call_expression' || parentType === 'generic_function');
          }
          jsTsCallBareOnly.set(bareKey, (jsTsCallBareOnly.get(bareKey) ?? true) && isBare);
          // #1020: a member call that cannot be a module-level function, and a
          // plain call to a parameter or local. Only for the call's own name:
          // a receiver-typed or rewritten callee already names its target.
          const siteScope = callNodeId === undefined ? undefined : callSiteScopes?.get(callNodeId);
          const isMember = effectiveCallee === callee && (
            language === SupportedLanguages.Rust
              // `x.m()` is always a method: a free function needs `m(x)` or `path::m()`.
              ? callName.node.type === 'field_identifier'
              : language === SupportedLanguages.PHP
                // `$x->m()` and `X::m()` never reach a function.
                ? phpCallKind === 'member' || phpCallKind === 'static'
                : !isBare && siteScope?.localReceiver === true);
          const isLocal = isBare && siteScope?.localCallee === true;
          callMemberOnly.set(bareKey, (callMemberOnly.get(bareKey) ?? true) && isMember);
          callLocalOnly.set(bareKey, (callLocalOnly.get(bareKey) ?? true) && isLocal);
          callMemberOrLocal.set(bareKey, (callMemberOrLocal.get(bareKey) ?? true) && (isMember || isLocal));
        }
        if (language === SupportedLanguages.Java && !builtinCall) {
          javaTypedSites.set(bareKey, (javaTypedSites.get(bareKey) ?? true) && typedReceiver?.type !== undefined);
        }
        if (builtinCall) {
          // Only the typed relationship below.
        } else if (!seen.has(callKey)) {
          seen.add(callKey);
          const rel: ParsedRelationship = {
            srcName: caller,
            ...srcIdentity,
            dstName: effectiveCallee,
            predicate: 'CALLS',
            ...(phpCallKind ? { phpCallKind } : {}),
            ...(superCall ? { superCall: true as const } : {}),
          };
          relationships.push(rel);
          callRelationships.set(bareKey, rel);
          if (tracksBareCalls) jsTsCallRelationship.set(bareKey, rel);
        } else {
          // The call also names what an earlier typed relationship named: it is
          // a call in its own right, so it keeps its name-based fallback.
          delete callRelationships.get(bareKey)?.receiverOnly;
          if (!superCall) delete callRelationships.get(bareKey)?.superCall;
        }
        // Java: how this site passes its arguments, on the call's relationship
        // and on its typed one, so each can pick the overload it resolves to.
        const javaShape = language === SupportedLanguages.Java ? javaCallShape(callCapture?.node) : null;
        if (!builtinCall) addJavaCallShape(callRelationships.get(bareKey), javaShape);
        if (typedReceiver) {
          // `Type.member`, `receiver.member` for a factory-typed receiver, or
          // Java `Type.getB().member` for a chain.
          const chain = typedReceiver.chain?.length ? `${typedReceiver.chain.map(m => `${m}()`).join('.')}.` : '';
          const typedName = `${typedReceiver.type ?? typedReceiver.receiver}.${chain}${callee}`;
          const typedKey = `${scope}\x00${typedName}`;
          const receiver = typedReceiver.type
            ? { receiverType: typedReceiver.type, ...(chain ? { receiverChain: typedReceiver.chain } : {}) }
            : { receiverFactory: typedReceiver.factory! };
          const named = callRelationships.get(typedKey);
          if (named) {
            // Same name as the call's own relationship: try the type first, then
            // fall back to that name as before.
            if (!named.receiverType && !named.receiverFactory) Object.assign(named, receiver);
          } else if (!seen.has(typedName)) {
            seen.add(typedName);
            const rel: ParsedRelationship = { srcName: caller, ...srcIdentity, dstName: typedName, predicate: 'CALLS', ...receiver, receiverOnly: true };
            relationships.push(rel);
            callRelationships.set(typedKey, rel);
          }
          addJavaCallShape(callRelationships.get(typedKey), javaShape);
        }
        // Java `Gate.matches()`: the caller also references the class `Gate`,
        // which a static-only class would otherwise never be linked to (#1137).
        if (language === SupportedLanguages.Java && typedReceiver?.staticType && typedReceiver.type) {
          referenceStaticType(caller, typedReceiver.type, callerEntity?.identityKey);
        }
        continue;
      }

      // Type reference captures
      const refType = match.captures.find((c: any) => c.name === 'reference.type');
      if (refType) {
        const typeName = refType.node.text;
        if (!typeName || TYPE_BUILTINS.has(typeName) || typeName.length <= 1) continue;

        // Prefer the enclosing function/method so parameter and return-type references
        // point back to the actual caller. Fall back to class, then file.
        const refLine = refType.node.startPosition.row + 1;
        const srcEntity = match.branch ? null : enclosingDefinitionEntity(entities, refLine);
        const src = (match.branch
          ? match.branch.memberAround(refType.node) ?? match.branch.typeAround(refType.node, typeName)
          : (srcEntity ? qualifiedKey(srcEntity) : null) ?? findEnclosing(classRanges, refLine, typeName))
          ?? fileName;

        recordJsTsImportUse('REFERENCES', src, typeName, refType.node, typeName, 'type');

        // Per node, like calls: a later Java overload holds its own references.
        const refScope = srcEntity?.identityKey ?? src;
        if (!seenRefs.has(refScope)) seenRefs.set(refScope, new Set());
        const seen = seenRefs.get(refScope)!;
        if (!seen.has(typeName)) {
          seen.add(typeName);
          const rel: ParsedRelationship = {
            srcName: src,
            ...(srcEntity?.identityKey ? { srcIdentityKey: srcEntity.identityKey } : {}),
            dstName: typeName,
            predicate: 'REFERENCES',
          };
          relationships.push(rel);
          if (language === SupportedLanguages.Java) refRelationships.set(`${refScope}\x00${typeName}`, rel);
        } else if (language === SupportedLanguages.Java) {
          // Also a type reference in its own right, not only a static call's
          // receiver: it keeps its name-based fallback.
          delete refRelationships.get(`${refScope}\x00${typeName}`)?.receiverOnly;
        }
        continue;
      }
    }

    // Java `Util.MAX` and `Util::parse` reference the class like a static call does.
    for (const use of receiverFacts?.staticTypeUses?.() ?? []) {
      checkBudget();
      const user = enclosingDefinitionEntity(entities, use.line);
      referenceStaticType((user ? qualifiedKey(user) : null) ?? findEnclosing(classRanges, use.line, '') ?? fileName, use.type, user?.identityKey);
    }

    for (const [bareKey, rel] of jsTsCallRelationship) {
      if (jsTsCallBareOnly.get(bareKey) === true) rel.bareCall = true;
      if (callMemberOnly.get(bareKey) === true) rel.memberCall = true;
      if (callLocalOnly.get(bareKey) === true) rel.localCallee = true;
      // Some sites call a local, the rest are member calls: no site reaches a
      // module-level function, and only the member sites reach anything, so
      // the relationship resolves as a member call.
      else if (callMemberOrLocal.get(bareKey) === true) rel.memberCall = true;
    }
    // Per node, like the sites: each Java overload has its own entry.
    const receiverTypedCalls = [...javaTypedSites].filter(([key, all]) => all && callRelationships.has(key)).map(([key]) => key);

    // A single relationship can represent multiple same-name uses in one scope.
    // Mark it local-only only when every captured use is shadowed; if any use still
    // sees the import, the cross-file edge remains meaningful.
    for (const rel of relationships) {
      const key = `${rel.predicate}\x00${rel.srcName}\x00${rel.dstName}`;
      const hasUnshadowedUse = jsTsImportUseHasUnshadowed.get(key);
      if (hasUnshadowedUse === false) {
        rel.importBinding = false;
      } else if (
        hasUnshadowedUse === true &&
        entities.some(entity => entity.kind !== 'file' && entity.kind !== 'module' && entity.name === rel.dstName)
      ) {
        // Usually an unshadowed import needs no annotation. Preserve an explicit
        // true only when a same-file definition elsewhere would otherwise make
        // the resolver apply its backward-compatible file-wide shadow fallback.
        rel.importBinding = true;
      }
    }

    // Neighbouring chunks are linked, so they have to be in file order.
    if (conditional?.matches.some(m => m.branch)) pendingChunks.sort((a, b) => a.startByte - b.startByte);
    for (const pendingChunk of pendingChunks) {
      const chunkText = source.slice(pendingChunk.startByte, pendingChunk.endByte);
      const contentHash = crypto.createHash('sha256').update(chunkText).digest('hex').slice(0, 16);
      chunks.push({
        ...pendingChunk,
        contentHash,
      });
    }

    // Fallback: if no semantic chunks found, emit one file_body chunk covering the whole file
    if (chunks.length === 0) {
      const contentHash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
      chunks.push({
        name: null,
        chunkKind: 'file_body',
        lineStart: 1,
        lineEnd: sourceLineCount,
        startByte: 0,
        endByte: source.length,
        contentHash,
        language,
      });
    }

    // Elixir: a function/macro with multiple clauses (guards, pattern-matched heads,
    // or several arities) is emitted as one entity per clause; they collapse to a
    // single node keyed by (container, name). Merge them so the surviving node spans
    // the whole clause group (first clause start .. last clause end) instead of only
    // the first clause. (Per-arity identity, e.g. changeset/2 vs changeset/3, is a
    // larger follow-up: it needs call-arity capture to keep call resolution precise.)
    if (language === SupportedLanguages.Elixir) {
      const firstByKey = new Map<string, ParsedEntity>();
      const dropIdx: number[] = [];
      entities.forEach((e, i) => {
        if (e.kind !== 'function' && e.kind !== 'macro') return;
        const key = `${e.kind} ${e.container ?? ''} ${e.name}`;
        const keep = firstByKey.get(key);
        if (keep) {
          keep.lineStart = Math.min(keep.lineStart, e.lineStart);
          keep.lineEnd = Math.max(keep.lineEnd, e.lineEnd);
          dropIdx.push(i);
        } else {
          firstByKey.set(key, e);
        }
      });
      for (let j = dropIdx.length - 1; j >= 0; j--) entities.splice(dropIdx[j], 1);
    }

    const exportPublicNames = isJsTs ? extractJsExportPublicNames(tree.rootNode) : [];
    const isTsSource = language === SupportedLanguages.TypeScript && !TS_DECLARATION_FILE.test(filePath);
    if (language === SupportedLanguages.TypeScript) {
      for (const [name, spec] of tsRequireAliases(tree.rootNode)) importAliases[name] ??= spec;
    }
    if (language === SupportedLanguages.Rust) {
      for (const [name, modulePath] of rustModuleAliases(tree.rootNode)) importAliases[name] ??= modulePath;
    }
    const tsGlobalTypes = isTsSource ? tsGlobalTypeNames(tree.rootNode) : [];
    const javaOverloads = [...javaSignatures].filter(([, signatures]) => signatures.length > 1);
    const tsModule = isTsSource && isTsModule(tree.rootNode);

    return {
      filePath,
      language,
      entities,
      chunks,
      relationships,
      importAliases: Object.keys(importAliases).length > 0 ? importAliases : undefined,
      importBindings: importBindings.length > 0 ? importBindings : undefined,
      exportPublicNames: exportPublicNames.length > 0 ? exportPublicNames : undefined,
      // Spread rather than `: undefined` so the key is absent for every non-PHP
      // file. A key that is present-but-undefined still serializes, which would
      // rewrite every checked-in parseFile snapshot for no behavioural reason.
      ...(phpNamespaces.blocks > 0 ? { phpNamespaceBlocks: phpNamespaces.blocks } : {}),
      // Absent unless true, for the same reason.
      ...((conditional ? !conditional.clean : tree.rootNode.hasError) ? { hasParseErrors: true as const } : {}),
      ...(receiverFacts?.factories.length ? { receiverFactories: receiverFacts.factories } : {}),
      ...(receiverFacts?.heritage.length ? { receiverHeritage: receiverFacts.heritage } : {}),
      ...(phpHeritage.length
        ? { receiverHeritage: phpHeritage.sort((a, b) => a[0] - b[0]).map(([, child, parent]): [string, string] => [child, parent]) }
        : {}),
      ...(phpAbstractMembers.size ? { phpAbstractMembers: [...phpAbstractMembers].sort() } : {}),
      ...(receiverFacts?.package ? { receiverPackage: receiverFacts.package } : {}),
      ...(receiverTypedCalls.length ? { receiverTypedCalls } : {}),
      ...(javaOverloads.length ? { overloads: javaOverloads } : {}),
      ...(tsGlobalTypes.length ? { tsGlobalTypes } : {}),
      ...(tsModule ? { tsModule: true as const } : {}),
      ...(bareMembers.size ? { bareMembers: [...bareMembers].sort() } : {}),
      ...(callSiteFacts?.propertyReferences.size ? { propertyReferences: [...callSiteFacts.propertyReferences].sort() } : {}),
      fileRole: classifyFileRole(filePath, source),
    };
  } catch (e) {
    if (process.env.IX_PARSE_DEBUG === '1') console.error('parseFile threw:', e);
    opts.onFailure?.({ reason: e instanceof ParseBudgetExceeded ? 'timeout' : 'error', message: String(e) });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Cross-file CALLS resolution
// ---------------------------------------------------------------------------

/** A cross-file edge, any predicate, resolved to the file that defines its target. */
export interface ResolvedEdge {
  srcFilePath: string;
  srcName: string;
  dstFilePath: string;          // file where the destination symbol is actually defined
  dstName: string;              // plain name as it appears in the relationship
  dstQualifiedKey: string;      // qualified key used for nodeId in the defining file
  predicate: EdgePredicate;     // "CALLS" | "EXTENDS"
  confidence: number;           // 0.9 import-scoped | 0.8 transitive | 0.5 global
  /** Which resolution tier produced the edge; written on the edge with `confidence`. */
  tier?: ResolutionTier;
  phpCallKind?: ParsedRelationship['phpCallKind'];
  /**
   * Java: the relationship's `srcIdentityKey`, when it has one. Callers that
   * are overloads of each other share `srcName`, so this is what tells apart
   * which of them the edge belongs to.
   */
  srcIdentityKey?: string;
  /**
   * Java CALLS: the identity key of the overload the call sites select, when
   * it is not the first (`FileParseResult.overloads`). Absent: the node of
   * `dstQualifiedKey`, as before. A relationship whose sites call several
   * overloads resolves to one edge per overload.
   */
  dstIdentityKey?: string;
}

/**
 * `type`: a lexical receiver type resolved an exact member (confidence 0.95).
 * `binding`: an explicit import binding names the target. `import`: the
 * target is in a file this one imports (or the import itself). `transitive`:
 * one re-export hop away. `qualifier`: a dotted name's qualifier picked the
 * file. `global`: the only definition of the name anywhere.
 */
export type ResolutionTier = 'type' | 'binding' | 'import' | 'transitive' | 'qualifier' | 'global';

// ---------------------------------------------------------------------------
// resolveEdges helpers
// ---------------------------------------------------------------------------

/** Build the qualified key for an entity (mirrors buildPatch's entityQKey logic). */
function qualifiedKey(e: ParsedEntity): string {
  return e.container ? `${e.container}.${e.name}` : e.name;
}

const PHP_TYPE_KINDS = new Set(['class', 'interface', 'trait', 'enum']);

function trimPhpNamespace(namespace: string | undefined): string {
  if (!namespace) return '';
  let start = 0;
  let end = namespace.length;
  while (start < end && namespace.charCodeAt(start) === 92) start++;
  while (end > start && namespace.charCodeAt(end - 1) === 92) end--;
  return namespace.slice(start, end);
}

/**
 * The lower-cased short name a PHP class `use` binds: its alias, else the last
 * segment of the FQCN. Undefined for function/const imports, for non-imports,
 * and for an aliased import that does not carry the alias it binds (hand-built
 * or older parse results), which stays unresolved rather than mis-bound.
 */
function phpImportedLocal(rel: ParsedRelationship): string | undefined {
  if (rel.predicate !== 'IMPORTS' || rel.importKind === 'function' || rel.importKind === 'const') return undefined;
  if (typeof rel.importRaw !== 'string') return undefined;
  if (rel.importAliased) return rel.importLocal ? rel.importLocal.toLowerCase() : undefined;
  return rel.importRaw.replace(/^\\+/, '').toLowerCase().split('\\').pop() || undefined;
}

function phpTypeFqcn(entity: ParsedEntity): string | undefined {
  if (entity.language !== SupportedLanguages.PHP || !PHP_TYPE_KINDS.has(entity.kind) || entity.container) {
    return undefined;
  }
  const namespace = trimPhpNamespace(entity.packageScope);
  return `${namespace ? `${namespace}\\` : ''}${entity.name}`.toLowerCase();
}

function ambiguousPhpTypeNames(entities: ParsedEntity[]): Set<string> {
  const counts = new Map<string, number>();
  for (const entity of entities) {
    if (entity.language !== SupportedLanguages.PHP || !PHP_TYPE_KINDS.has(entity.kind) || entity.container) {
      continue;
    }
    const name = entity.name.toLowerCase();
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}

/**
 * `public -> local` for the export names that rename an entity of the file
 * itself. A renaming re-export names another module's export, so it is left
 * out: a same-named local entity is not what it exports.
 */
function localPublicNames(names: NonNullable<FileSummary['exportPublicNames']>): Map<string, string> {
  return new Map(names.filter(name => name[2] === undefined).map(([pub, local]) => [pub, local]));
}

/**
 * What resolution needs from a file it resolves TO (see `FileSummary`). The
 * same rules `resolveEdges` applies to a batch file, so a file looks the same
 * to resolution whether it is in the batch or only in the index.
 */
export function summarizeParseResult(r: FileParseResult): FileSummary {
  const qkeys: Array<[string, string]> = [];
  for (const e of r.entities) {
    if (e.kind === 'file' || e.kind === 'module') continue;
    qkeys.push([e.name, qualifiedKey(e)]);
  }
  const exportPublicNames = r.exportPublicNames?.map((n): [string, string, string?] =>
    n.source === undefined ? [n.public, n.local] : [n.public, n.local, n.source]);
  let phpTypes: Array<[string, string]> | undefined;
  if (r.language === SupportedLanguages.PHP) {
    const ambiguous = ambiguousPhpTypeNames(r.entities);
    phpTypes = [];
    for (const e of r.entities) {
      const fqcn = phpTypeFqcn(e);
      if (fqcn && !ambiguous.has(e.name.toLowerCase())) phpTypes.push([fqcn, e.name]);
    }
  }
  const imports: FileSummary['imports'] = [];
  const refs = new Set<string>();
  for (const rel of r.relationships) {
    if (rel.predicate === 'IMPORTS') {
      imports.push({
        dstName: rel.dstName,
        ...(typeof rel.importRaw === 'string' ? { importRaw: rel.importRaw } : {}),
        ...(rel.importKind ? { importKind: rel.importKind } : {}),
        ...(typeof rel.importScope === 'string' ? { importScope: rel.importScope } : {}),
        ...(rel.importVia ? { importVia: rel.importVia } : {}),
        ...(rel.importAliased ? { importAliased: true } : {}),
        ...(rel.importLocal ? { importLocal: rel.importLocal } : {}),
      });
    } else if (rel.predicate === 'CALLS' || rel.predicate === 'REFERENCES' || rel.predicate === 'EXTENDS') {
      refs.add(rel.dstName);
      if (rel.receiverType) refs.add(rel.receiverType);
      if (rel.receiverFactory) refs.add(rel.receiverFactory);
    }
  }
  const summary = {
    filePath: r.filePath,
    language: r.language,
    entityCount: r.entities.length,
    qkeys,
    ...(exportPublicNames ? { exportPublicNames } : {}),
    imports,
    ...(phpTypes ? { phpTypes } : {}),
    ...(r.phpNamespaceBlocks && r.phpNamespaceBlocks > 1 ? { phpNamespaceBlocks: r.phpNamespaceBlocks } : {}),
    ...(r.receiverFactories ? { receiverFactories: r.receiverFactories } : {}),
    ...(r.receiverHeritage ? { receiverHeritage: r.receiverHeritage } : {}),
    ...(r.phpAbstractMembers ? { phpAbstractMembers: r.phpAbstractMembers } : {}),
    ...(r.receiverPackage ? { receiverPackage: r.receiverPackage } : {}),
    ...(r.importAliases ? { importAliases: r.importAliases } : {}),
    ...(r.tsGlobalTypes ? { tsGlobalTypes: r.tsGlobalTypes } : {}),
    ...(r.tsModule ? { tsModule: true as const } : {}),
    ...(r.overloads?.length ? { overloads: r.overloads } : {}),
    // Always present, so a summary written before #1020 (no field) is told
    // apart from one with no bare members.
    bareMembers: r.bareMembers ?? [],
    ...(r.propertyReferences ? { propertyReferences: r.propertyReferences } : {}),
    refs: [...refs].sort(),
  };
  return { ...summary, sig: summarySignature(summary) };
}

/**
 * Given a file's qualified-key map and a plain callee name, return the single
 * unambiguous qualified key, or null if the name maps to 0 or >1 entities.
 * Callers must treat null as "do not emit" to avoid dangling nodeIds.
 */
function bestQKey(
  fileQKeys: Map<string, Map<string, string[]>>,
  filePath: string,
  plainName: string,
  preferredQKey?: string,
): string | null {
  const qks = [...new Set(fileQKeys.get(filePath)?.get(plainName) ?? [])];
  if (preferredQKey && qks.includes(preferredQKey)) return preferredQKey;
  return qks.length === 1 ? qks[0] : null;
}

function bestPhpQKey(
  fileQKeys: Map<string, Map<string, string[]>>,
  filePath: string,
  plainName: string,
  preferredQKey?: string,
): string | null {
  const qks = [...new Set(
    [...(fileQKeys.get(filePath) ?? [])]
      .filter(([name]) => name.toLowerCase() === plainName.toLowerCase())
      .flatMap(([, keys]) => keys),
  )];
  if (preferredQKey) {
    const preferred = qks.find(key => key.toLowerCase() === preferredQKey.toLowerCase());
    if (preferred) return preferred;
  }
  return qks.length === 1 ? qks[0] : null;
}

// ---------------------------------------------------------------------------
// Global resolution index — pre-scan for cross-batch edge resolution
// ---------------------------------------------------------------------------

export interface GlobalResolutionIndex {
  fileHasSymbol:    Map<string, Set<string>>;
  fileQKeys:        Map<string, Map<string, string[]>>;
  filePublicNames?: Map<string, Map<string, string>>;
  symbolToFiles:    Map<string, string[]>;
  stemToFiles:      Map<string, string[]>;
  dirToIndexFiles:  Map<string, string[]>;
  packageToFiles:   Map<string, string[]>;
  goPkgDirToFiles:  Map<string, string[]>;
  goPkgPathToFiles: Map<string, string[]>;
  /** Python packages: directory name -> its `__init__.py` files. */
  pyPackageDirToFiles?: Map<string, string[]>;
  phpFqcnToTypes?:  Map<string, Array<{ filePath: string; typeName: string }>>;
  /**
   * Per-file summaries, every language, when the caller supplied them. With
   * them `resolveEdges` sees every target file exactly as it would if the file
   * were in the batch, so the batching does not change the result.
   */
  summaries?:       Map<string, FileSummary>;
}

/** `name -> qualified keys`, in entity order: what `resolveEdges` and buildPatch key on. */
function qkeyMapOf(summary: FileSummary): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [name, qk] of summary.qkeys) {
    const list = map.get(name) ?? [];
    list.push(qk);
    map.set(name, list);
  }
  return map;
}

/**
 * Build a GlobalResolutionIndex from a list of file paths and per-file
 * summaries. Covers the entire repository so that each streaming batch can
 * resolve edges pointing to files outside the batch.
 *
 * A file's symbols come from its summary (`summarizeParseResult`) and nowhere
 * else, so the index answers exactly as `resolveEdges` would with the file in
 * the batch. A path with no summary contributes to the path maps only.
 */
export function buildGlobalResolutionIndex(
  filePaths: string[],
  summaries?: Map<string, FileSummary>,
): GlobalResolutionIndex {
  // The sources and preParsed parameters that used to sit between these two
  // are gone (#968). A caller still passing four arguments would otherwise get
  // `summaries` silently ignored and an index with no symbols in it.
  if (arguments.length > 2) {
    throw new TypeError('buildGlobalResolutionIndex(filePaths, summaries): pass summaries as the second argument; sources and preParsed were removed');
  }
  const stemToFiles = new Map<string, string[]>();
  const dirToIndexFiles = new Map<string, string[]>();
  const packageToFiles = new Map<string, string[]>();
  const goPkgDirToFiles = new Map<string, string[]>();
  const goPkgPathToFiles = new Map<string, string[]>();
  const pyPackageDirToFiles = new Map<string, string[]>();
  const phpFqcnToTypes = new Map<string, Array<{ filePath: string; typeName: string }>>();

  // A summarized file is indexed by path too, so `resolveEdges` can rely on
  // the index's path maps holding every file it has a summary for.
  const indexPaths = summaries
    ? [...new Set([...filePaths, ...summaries.keys()])]
    : filePaths;
  for (const fp of indexPaths) {
    const ext = nodePath.extname(fp);
    const stem = nodePath.basename(fp, ext);

    // stemToFiles
    const stemList = stemToFiles.get(stem) ?? [];
    stemList.push(fp);
    stemToFiles.set(stem, stemList);

    // dirToIndexFiles
    if (stem === 'index') {
      const dirName = nodePath.basename(nodePath.dirname(fp));
      const dirList = dirToIndexFiles.get(dirName) ?? [];
      dirList.push(fp);
      dirToIndexFiles.set(dirName, dirList);
    }

    // pyPackageDirToFiles (Python): `pkg/__init__.py` is what `import pkg` names.
    if (stem === '__init__' && ext === '.py') {
      const dirName = nodePath.basename(nodePath.dirname(fp));
      const dirList = pyPackageDirToFiles.get(dirName) ?? [];
      dirList.push(fp);
      pyPackageDirToFiles.set(dirName, dirList);
    }

    // packageToFiles (Scala/Java)
    if (ext === '.scala' || ext === '.java') {
      const dir = nodePath.dirname(fp);
      const parts = dir.split(/[/\\]/);
      const maxDepth = Math.min(8, parts.length);
      for (let i = parts.length - 1; i >= parts.length - maxDepth; i--) {
        const pkg = parts.slice(i).join('.');
        const list = packageToFiles.get(pkg) ?? [];
        list.push(fp);
        packageToFiles.set(pkg, list);
      }
    }

    // goPkgDirToFiles / goPkgPathToFiles (Go)
    if (ext === '.go') {
      const dirName = nodePath.basename(nodePath.dirname(fp));
      const goDirList = goPkgDirToFiles.get(dirName) ?? [];
      goDirList.push(fp);
      goPkgDirToFiles.set(dirName, goDirList);

      const parts = nodePath.dirname(fp).replace(/\\/g, '/').split('/').filter(Boolean);
      const maxDepth = Math.min(8, parts.length);
      for (let i = parts.length - 1; i >= parts.length - maxDepth; i--) {
        const pkgPath = parts.slice(i).join('/');
        const pkgList = goPkgPathToFiles.get(pkgPath) ?? [];
        pkgList.push(fp);
        goPkgPathToFiles.set(pkgPath, pkgList);
      }
    }
  }

  // Entity maps, from the summaries alone.
  const fileQKeys = new Map<string, Map<string, string[]>>();
  const filePublicNames = new Map<string, Map<string, string>>();
  const fileHasSymbol = new Map<string, Set<string>>();
  const symbolToFiles = new Map<string, string[]>();

  if (summaries) {
    for (const [fp, summary] of summaries) {
      const qkMap = qkeyMapOf(summary);
      fileQKeys.set(fp, qkMap);
      fileHasSymbol.set(fp, new Set(qkMap.keys()));
      if (summary.exportPublicNames) filePublicNames.set(fp, localPublicNames(summary.exportPublicNames));
      for (const [fqcn, typeName] of summary.phpTypes ?? []) {
        const entries = phpFqcnToTypes.get(fqcn) ?? [];
        if (!entries.some(entry => entry.filePath === fp && entry.typeName === typeName)) {
          entries.push({ filePath: fp, typeName });
        }
        phpFqcnToTypes.set(fqcn, entries);
      }
    }
  }

  for (const [fp, symbols] of fileHasSymbol) {
    for (const sym of symbols) {
      const list = symbolToFiles.get(sym) ?? [];
      list.push(fp);
      symbolToFiles.set(sym, list);
    }
  }

  return {
    fileHasSymbol,
    fileQKeys,
    filePublicNames,
    symbolToFiles,
    stemToFiles,
    dirToIndexFiles,
    packageToFiles,
    goPkgDirToFiles,
    goPkgPathToFiles,
    pyPackageDirToFiles,
    phpFqcnToTypes,
    ...(summaries ? { summaries } : {}),
  };
}

// Commodity callee names for the fuzzy resolution tiers (transitive re-export +
// global symbol fallback; see resolveEdges). Those tiers resolve a call on bare
// name alone and can cross module/package/repo boundaries. Builtin / stdlib
// instance methods (`path.resolve()`, `arr.map()`, `obj.get()`, `promise.then()`)
// are recorded by the parser as a bare callee name, so a single narrowed match
// links them to whatever unrelated file happens to export a top-level symbol of
// the same name (observed: `path.resolve()` -> an unrelated repo's `resolve`;
// `.get()`/`.map()` -> a client class's `get`/`map`).
//
// Deliberately conservative: ONLY names that are overwhelmingly builtin instance
// methods (Array / Object / Map / Set / Promise / Function / JSON) and are
// essentially never legitimate standalone project-function targets. Domain verbs
// that double as real function names (run, build, create, save, parse, process,
// handle, load, send, start, init, filter, find, on/emit, ...) are intentionally
// EXCLUDED — projects legitimately resolve those across files, so gating them
// would drop real edges. The frequency gate below catches project-specific
// commodities that this static list does not. The precise direct-import tier
// (confidence 0.9) is never gated, so an explicitly-imported `get`/`map` still
// resolves.
const COMMODITY_CALLEE_NAMES: ReadonlySet<string> = new Set([
  // Array / iterable builtins
  'map', 'forEach', 'reduce', 'reduceRight', 'flatMap', 'flat',
  'push', 'pop', 'shift', 'unshift', 'splice', 'slice', 'concat',
  // Map / Set / Object builtins
  'get', 'set', 'has', 'keys', 'values', 'entries',
  // Promise builtins
  'then', 'catch', 'finally', 'resolve', 'race', 'allSettled',
  // Function / JSON / Object builtins
  'bind', 'call', 'apply', 'stringify', 'toString', 'valueOf', 'hasOwnProperty',
]);

// JS/TS globals that test runners (vitest `globals: true`, jest, mocha) and
// runtimes inject without an import. In an ES/CommonJS module a bare identifier
// is either declared in the file, bound by an import, or a global — a
// module-scope function in some other file is never in scope. An UNBOUND call to
// one of these names is therefore the global, and resolveEdges does not link it
// to whatever in-repo symbol shares the name (observed: every test file's
// `describe(...)` resolved to test-fixtures' `SampleCommand.describe`). An
// explicit import binding or a same-file definition still wins.
const JS_AMBIENT_CALLEES: ReadonlySet<string> = new Set([
  'describe', 'it', 'test', 'expect', 'suite', 'bench',
  'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
  'xdescribe', 'fdescribe', 'xit', 'fit', 'xtest',
  'vi', 'jest',
  'queueMicrotask', 'structuredClone', 'setImmediate', 'clearImmediate',
  'atob', 'btoa', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
]);

/** A JS/TS import specifier that names a package rather than a path. */
function isBarePackageSpecifier(spec: string): boolean {
  return spec.length > 0 && !spec.startsWith('.') && !spec.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(spec);
}

/**
 * Whether `filePath` plausibly lives inside the package a bare specifier names:
 * some directory on its path is the package name (`@acme/utils` ->
 * `.../utils/...`) or its unscoped monorepo spelling (`@babel/types` ->
 * `.../babel-types/...`). Node builtins (`node:fs`) are never in-repo.
 */
function fileIsInsidePackage(
  filePath: string,
  spec: string,
  packageDirOf?: (packageName: string) => string | undefined,
): boolean {
  // A package this repo declares (its tracked package.json names it) is
  // exactly that directory, whatever it is called: a library's own tests
  // import it by name (`from "mylib"`) from a folder no directory name
  // matches. The directory-name guess below is for everything else.
  const declared = packageDirOf?.(packageNameOf(spec));
  if (declared !== undefined) {
    const file = filePath.replace(/\\/g, '/');
    return declared === '' || file.startsWith(`${declared}/`);
  }
  if (spec.startsWith('node:')) return false;
  const parts = spec.split('/');
  const scope = spec.startsWith('@') ? parts[0].slice(1) : undefined;
  const name = scope !== undefined ? parts[1] : parts[0];
  if (!name) return false;
  const dirs = filePath.replace(/\\/g, '/').split('/').slice(0, -1);
  return dirs.includes(name) || (scope !== undefined && dirs.includes(`${scope}-${name}`));
}

/** The package part of a bare specifier: `@acme/utils/dates` -> `@acme/utils`, `lodash/fp` -> `lodash`. */
function packageNameOf(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// A symbol defined in this many or more distinct files across the resolution
// set is a project-level commodity; a single narrowed fuzzy-tier match for it is
// not trustworthy. (Tunable; the named-list above carries the builtin-method load.)
const COMMODITY_DEF_FILE_THRESHOLD = 5;

/** A TypeScript declaration file (`x.d.ts`, `x.d.mts`, `x.d.cts`): ambient types, visible without an import. */
const TS_DECLARATION_FILE = /\.d\.[cm]?ts$/;

/**
 * Resolves CALLS and EXTENDS relationships to their cross-file targets by
 * building a symbol table and import map over the full batch of parsed files.
 *
 * Tiers (in priority order):
 *   0.9 — import-scoped: dst is in a file the src explicitly imports
 *   0.8 — transitive import-scoped: one re-export hop away
 *   0.5 — global fallback: dst exists in exactly one other file (unambiguous)
 *
 * Same-file edges are already handled correctly by buildPatch and are not
 * emitted here.
 *
 * Import resolution handles:
 *   - Stem-based:      './payments'     → 'payments.ts'
 *   - Path-aliased:    '@/lib/payments' → 'payments.ts'  (last segment)
 *   - Directory index: './services'     → 'services/index.ts'
 *   - Bare aliases:    '@components'    → 'components.ts' (strip leading non-word chars)
 *   - Dotted paths:    'ix.memory.model.Edge' → stem 'Edge' → 'Edge.scala'
 *                      (handles Scala/Java package imports where tree-sitter
 *                       emits each identifier separately)
 *
 * Qualified-key resolution:
 *   - Module-level function/class: dstQualifiedKey === dstName
 *   - Unambiguous class method: dstQualifiedKey === 'ClassName.method'
 *   - Ambiguous (two entities share the same plain name): edge not emitted
 */
export function resolveEdges(
  results: FileParseResult[],
  stats?: {
    importLookups: number; transitiveLookups: number; globalFallbacks: number;
    globalCandidateTotal: number; resolvedImport: number; resolvedTransitive: number;
    resolvedGlobal: number; resolvedQualifier: number; skippedSameFile: number; skippedAmbiguous: number;
    /** Exact members of an inferred receiver type (optional for older callers). */
    resolvedType?: number;
  },
  globalIndex?: GlobalResolutionIndex,
  opts?: {
    // Multi-repo co-ingest (Ix#225 Path 1). repoOf maps a file path to its repo;
    // packageOf maps an import module name to the repo that publishes it. With
    // both, a CROSS-repo edge is kept only when the source repo actually imports
    // the target repo's package — killing same-named-symbol false edges between
    // unrelated repos while preserving genuine cross-repo edges (which ARE
    // dependency-backed). Absent (single-repo ingest) => no gating, no change.
    repoOf?: (filePath: string) => string | undefined;
    packageOf?: (moduleName: string) => string | undefined;
    // Ground-truth member->member dependency graph from build manifests (npm deps,
    // Cargo [dependencies], go.mod require, Maven <dependency>, ...). Seeds the
    // cross-repo gate so genuine edges survive even where import-to-package matching
    // can't bridge the gap (e.g. Java's Maven artifactId vs `import com.google...`).
    declaredRepoDeps?: Record<string, string[]>;
    // JS/TS package name -> the directory (workspace-relative, POSIX, '' for
    // the root) whose package.json declares it, when exactly one does.
    packageDirOf?: (packageName: string) => string | undefined;
    // Workspace-aware JS/TS module resolution supplied by the CLI. `undefined`
    // preserves the existing fallback; an empty array is authoritative and
    // prevents a configured import from falling through to an unrelated stem.
    resolveModuleSpecifier?: (
      srcFilePath: string,
      specifier: string,
      kind?: 'runtime' | 'types',
    ) => string[] | undefined;
  },
): ResolvedEdge[] {
  // Provide a default no-op stats bag when caller passes none (backward compat).
  if (!stats) stats = {
    importLookups: 0, transitiveLookups: 0, globalFallbacks: 0,
    globalCandidateTotal: 0, resolvedImport: 0, resolvedTransitive: 0,
    resolvedGlobal: 0, resolvedQualifier: 0, skippedSameFile: 0, skippedAmbiguous: 0,
  };
  // Every file this call can resolve TO: the index's summaries with the batch's
  // own laid over them. Everything below that describes a target file -- its
  // symbols, exports, language, imports -- is derived from this and never from
  // `results`, so a batch resolves exactly as the whole repository would
  // (IN-09). `results` is only the set of files whose edges are resolved.
  // Files the index knows only through its older per-language maps (a caller
  // that passed no summaries) keep those entries.
  const batchSummaries = results.map(summarizeParseResult);
  const summaries = new Map<string, FileSummary>(globalIndex?.summaries ?? []);
  for (const s of batchSummaries) summaries.set(s.filePath, s);
  // #1020: the names some file sets as a property on an instance, prototype or
  // class to a function or module from outside (FileSummary.propertyReferences),
  // by language family. A member call of such a name may reach a module-level
  // function that way from another file (`this.validate()` in a subclass of a
  // base that does `this.validate = validate`), so it resolves as a plain call,
  // as it did before #1020. Any file of the language counts: the class that
  // gets the property can be several `extends` hops away, or mixed in by a
  // sibling or through a re-export, and a narrower test lost those edges. The
  // cost is that one unrelated file with such a property keeps the name-based
  // edge for that name, which is what every member call got before.
  const propertyReferenceKey = (language: string | undefined, name: string): string | undefined =>
    language === SupportedLanguages.Python ? `py\0${name}`
      : language === SupportedLanguages.JavaScript || language === SupportedLanguages.TypeScript ? `js\0${name}` : undefined;
  const propertyReferenceNames = new Set<string>();
  for (const s of summaries.values()) {
    for (const name of s.propertyReferences ?? []) {
      const key = propertyReferenceKey(s.language, name);
      if (key) propertyReferenceNames.add(key);
    }
  }
  const propertyReferenceReaches = (language: string | undefined, name: string): boolean =>
    propertyReferenceNames.has(propertyReferenceKey(language, name) ?? '');
  // The index's maps already hold every file it has a summary for (its symbol
  // maps from the summaries, its path maps from paths and summaries alike), so
  // only the batch's own summaries are laid over them below. Redoing the whole
  // index here cost every call O(repository), and the path maps' de-dup made
  // it quadratic in the size of a common stem (`index`, `__init__`).
  // Renamed-import call resolution (Z): a call to a renamed local binding (`import
  // { format as fmt }; fmt()`) should resolve as the provider's public symbol
  // (`format`), so in-repo AND co-ingest resolution link it to the real definition.
  // Map per file: local binding name -> imported public symbol, excluding default
  // and no-op named imports from the by-name rewrite. Provider public-name
  // resolution below handles those bindings against the imported file itself.
  const callBindings = new Map<string, Map<string, string>>();
  const importBindingsByLocal = new Map<string, Map<string, ImportBinding>>();
  const relativeCallBindings = new Map<string, Set<string>>();
  for (const r of results) {
    if (!r.importBindings) continue;
    for (const b of r.importBindings) {
      let imports = importBindingsByLocal.get(r.filePath);
      if (!imports) { imports = new Map(); importBindingsByLocal.set(r.filePath, imports); }
      if (!imports.has(b.local)) imports.set(b.local, b);
      if (
        b.pkg.startsWith('./') || b.pkg.startsWith('../') ||
        (r.language === SupportedLanguages.Python && b.pkg.startsWith('.'))
      ) {
        let bindings = relativeCallBindings.get(r.filePath);
        if (!bindings) { bindings = new Set(); relativeCallBindings.set(r.filePath, bindings); }
        bindings.add(b.local);
      }
      if (b.imported === 'default' || b.local === b.imported) continue;
      let m = callBindings.get(r.filePath);
      if (!m) { m = new Map(); callBindings.set(r.filePath, m); }
      if (!m.has(b.local)) m.set(b.local, b.imported);
    }
  }
  const phpFqcnImportsByLocal = new Map<string, Map<string, string | null>>();
  // The namespace of a batch file with exactly one, for a receiver type named
  // in a file that declares no type of its own (see phpReceiverProviders).
  const phpCallerNamespace = new Map<string, string>();
  for (const result of results) {
    if (result.language !== SupportedLanguages.PHP) continue;
    if (result.phpNamespaceBlocks === undefined) phpCallerNamespace.set(result.filePath, '');
    else if (result.phpNamespaceBlocks === 1) {
      const scopes = new Set(result.entities.filter(e => e.packageScope).map(e => trimPhpNamespace(e.packageScope).toLowerCase()));
      if (scopes.size === 1) phpCallerNamespace.set(result.filePath, [...scopes][0]);
    }
    // A `use` is scoped to its namespace *block*, but this index is per file.
    // In a file with several namespaces, an import in one block would be
    // applied to the others — resolving a name that a later block declares
    // itself, and pointing it confidently at the wrong file. One namespace per
    // file is the PSR-12 norm, so skip the rare multi-block file entirely
    // rather than mis-resolve it; it simply keeps the pre-existing behaviour.
    //
    // The count comes from the parser's `namespace_definition` nodes, NOT from
    // the entities' packageScope. Two things are invisible from the entity side:
    // two blocks may declare the SAME namespace name (one distinct scope string,
    // still two scopes), and a block containing only `use` statements declares
    // no entities at all (no scope string, but its imports are still confined
    // to it). Both were mis-classified as single-namespace files.
    if ((result.phpNamespaceBlocks ?? 0) > 1) continue;
    for (const rel of result.relationships) {
      // Keyed by the name the clause binds: its alias (`use A\B as C` binds C,
      // not B), else the FQCN's last segment.
      const local = phpImportedLocal(rel);
      if (!local || typeof rel.importRaw !== 'string') continue;
      const fqcn = rel.importRaw.replace(/^\\+/, '').toLowerCase();
      const imports = phpFqcnImportsByLocal.get(result.filePath) ?? new Map<string, string | null>();
      if (!imports.has(local)) imports.set(local, fqcn);
      else if (imports.get(local) !== fqcn) imports.set(local, null);
      phpFqcnImportsByLocal.set(result.filePath, imports);
    }
  }
  // Cross-repo dependency graph: repo R depends on repo D when any file in R
  // imports a module published by D. Built from the raw IMPORTS relationships.
  const repoOf = opts?.repoOf;
  const packageOf = opts?.packageOf;
  let repoDeps: Map<string, Set<string>> | undefined;
  if (repoOf && packageOf) {
    repoDeps = new Map<string, Set<string>>();
    // Seed from the ground-truth declared-dependency graph (manifest deps). This
    // is the robust signal: it catches deps that import-matching misses (Java).
    if (opts?.declaredRepoDeps) {
      for (const [srcRepo, deps] of Object.entries(opts.declaredRepoDeps)) {
        for (const depRepo of deps) {
          if (depRepo === srcRepo) continue;
          let set = repoDeps.get(srcRepo);
          if (!set) { set = new Set<string>(); repoDeps.set(srcRepo, set); }
          set.add(depRepo);
        }
      }
    }
    for (const s of summaries.values()) {
      const srcRepo = repoOf(s.filePath);
      if (srcRepo === undefined) continue;
      for (const rel of s.imports) {
        // Prefer the raw specifier when the parser preserved it: a relative import
        // (./x, ../x) is intra-repo by construction and can NEVER denote another
        // repo's package, so packageOf rejects it and it seeds no cross-repo dep.
        // Only bare/package specifiers (@scope/name, name) can. Falls back to the
        // flattened stem for imports without a raw specifier (no behavior change).
        const mod = typeof rel.importRaw === 'string' ? rel.importRaw
                  : typeof rel.dstName === 'string' ? rel.dstName : '';
        const depRepo = mod ? packageOf(mod) : undefined;
        if (depRepo !== undefined && depRepo !== srcRepo) {
          let set = repoDeps.get(srcRepo);
          if (!set) { set = new Set<string>(); repoDeps.set(srcRepo, set); }
          set.add(depRepo);
        }
      }
    }
    // Transitive closure: a monorepo package re-exports its own dependencies
    // (e.g. @babel/core re-exports @babel/types), so a repo legitimately uses the
    // symbols of repos it depends on TRANSITIVELY. Without this, genuine
    // transitive cross-repo edges (helper -> core -> types) would be dropped.
    // Unrelated repos with no import path between them stay disconnected.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [, deps] of repoDeps) {
        for (const b of [...deps]) {
          const bdeps = repoDeps.get(b);
          if (bdeps) for (const c of bdeps) {
            if (!deps.has(c)) { deps.add(c); changed = true; }
          }
        }
      }
    }
  }
  // Disambiguate multiple candidates using the declared-dependency graph: a symbol
  // defined identically in several members (e.g. two repos each export `init`)
  // resolves to the one the SOURCE repo actually depends on. Same-repo and
  // unknown-repo candidates are always kept; cross-repo candidates survive only if
  // the source repo depends on their repo. This mirrors the post-resolution
  // cross-repo gate below, but is applied DURING resolution so an ambiguous-by-name
  // match folds onto the real cross-repo node instead of being skipped (which left
  // the call unresolved -> a phantom same-file dst / dangling edge, Ix#225). No-op
  // for single-repo ingests (no repoDeps) and for unambiguous matches (<= 1).
  const narrowByRepoDeps = (candidates: string[], srcFilePath: string): string[] => {
    if (!repoOf || !repoDeps || candidates.length <= 1) return candidates;
    const sr = repoOf(srcFilePath);
    if (sr === undefined) return candidates;
    const kept = candidates.filter(fp => {
      const dr = repoOf!(fp);
      if (dr === undefined || dr === sr) return true;
      return repoDeps!.get(sr)?.has(dr) === true;
    });
    return kept.length > 0 ? kept : candidates;
  };

  // A deterministic "entry file" per member repo: the file a cross-repo package
  // import couples to when no specific symbol resolves (e.g. a dynamic/property
  // API like `chalk[color]`). Prefers an index/main-style basename, then the
  // shallowest path, then lexical order — a total order, so it is independent of
  // the parse/iteration order. Only built for co-ingest (repoOf present).
  let entryFileOf: Map<string, string> | undefined;
  if (repoOf) {
    entryFileOf = new Map<string, string>();
    const ENTRY_NAMES = new Set(['index', 'main', 'mod', 'lib', '__init__', 'app', 'init']);
    const entryScore = (fp: string): [number, number, string] => {
      const norm = fp.replace(/\\/g, '/');
      const base = nodePath.basename(norm).replace(/\.[^.]+$/, '').toLowerCase();
      return [ENTRY_NAMES.has(base) ? 0 : 1, norm.split('/').length, norm];
    };
    const better = (a: [number, number, string], b: [number, number, string]) =>
      a[0] !== b[0] ? a[0] < b[0] : a[1] !== b[1] ? a[1] < b[1] : a[2] < b[2];
    const bestScore = new Map<string, [number, number, string]>();
    for (const filePath of summaries.keys()) {
      const repo = repoOf(filePath);
      if (repo === undefined) continue;
      const s = entryScore(filePath);
      const cur = bestScore.get(repo);
      if (!cur || better(s, cur)) { bestScore.set(repo, s); entryFileOf.set(repo, filePath); }
    }
  }
  // fileQKeys: seed from global index (cross-batch files), then batch entries override.
  // Mirrors the entityQKey computation in buildPatch so nodeIds match exactly.
  const fileQKeys = globalIndex
    ? new Map<string, Map<string, string[]>>(globalIndex.fileQKeys)
    : new Map<string, Map<string, string[]>>();
  for (const s of batchSummaries) fileQKeys.set(s.filePath, qkeyMapOf(s));  // overrides the index's own entry

  const filePublicNames = globalIndex
    ? new Map<string, Map<string, string>>(globalIndex.filePublicNames ?? [])
    : new Map<string, Map<string, string>>();
  for (const s of batchSummaries) {
    if (s.exportPublicNames) filePublicNames.set(s.filePath, localPublicNames(s.exportPublicNames));
    else filePublicNames.delete(s.filePath);
  }

  // fileHasSymbol: rebuilt from merged fileQKeys so per-batch overrides take effect.
  const fileHasSymbol = new Map<string, Set<string>>();
  for (const [fp, qkMap] of fileQKeys) {
    fileHasSymbol.set(fp, new Set(qkMap.keys()));
  }

  // Index entries for files that have no summary, then every summarized file's
  // own types, in summary order.
  const phpFqcnToTypes = new Map<string, Array<{ filePath: string; typeName: string }>>();
  for (const [fqcn, entries] of globalIndex?.phpFqcnToTypes ?? []) {
    const unsummarized = entries.filter(entry => !summaries.has(entry.filePath));
    if (unsummarized.length > 0) phpFqcnToTypes.set(fqcn, unsummarized);
  }
  for (const s of summaries.values()) {
    for (const [fqcn, typeName] of s.phpTypes ?? []) {
      const entries = phpFqcnToTypes.get(fqcn) ?? [];
      if (!entries.some(entry => entry.filePath === s.filePath && entry.typeName === typeName)) {
        entries.push({ filePath: s.filePath, typeName });
      }
      phpFqcnToTypes.set(fqcn, entries);
    }
  }

  // symbolToFiles: rebuilt from merged fileHasSymbol (not seeded directly — per-batch
  // overrides can change which files define a symbol).
  const symbolToFiles = new Map<string, string[]>();
  for (const [fp, symbols] of fileHasSymbol) {
    for (const sym of symbols) {
      const list = symbolToFiles.get(sym) ?? [];
      list.push(fp);
      symbolToFiles.set(sym, list);
    }
  }

  // fileLanguage: filePath → SupportedLanguages (fast language lookup without re-calling languageFromPath)
  const fileLanguage = new Map<string, SupportedLanguages>();
  for (const s of summaries.values()) fileLanguage.set(s.filePath, s.language);

  // "A.b" -> files whose qualified keys include it. The qualifier fallback
  // asked every file in the batch per dotted call; this answers it once.
  const qualifiedToFiles = new Map<string, string[]>();
  for (const [fp, qkMap] of fileQKeys) {
    for (const keys of qkMap.values()) {
      for (const qk of new Set(keys)) {
        const list = qualifiedToFiles.get(qk) ?? [];
        list.push(fp);
        qualifiedToFiles.set(qk, list);
      }
    }
  }

  // Add `fp` under `key` without touching the index's own array: the maps are
  // shallow copies, and pushing into a shared list leaked one batch's files
  // into the index every later batch resolves against.
  const addPath = (map: Map<string, string[]>, key: string, fp: string): void => {
    const list = map.get(key);
    if (!list) map.set(key, [fp]);
    else if (!list.includes(fp)) map.set(key, [...list, fp]);
  };

  // stemToFiles: seed from global index, then add batch entries.
  const stemToFiles = globalIndex
    ? new Map<string, string[]>(globalIndex.stemToFiles)
    : new Map<string, string[]>();
  for (const r of batchSummaries) {
    addPath(stemToFiles, nodePath.basename(r.filePath, nodePath.extname(r.filePath)), r.filePath);
  }

  // dirToIndexFiles: seed from global index, then add batch entries.
  const dirToIndexFiles = globalIndex
    ? new Map<string, string[]>(globalIndex.dirToIndexFiles)
    : new Map<string, string[]>();
  for (const r of batchSummaries) {
    const stem = nodePath.basename(r.filePath, nodePath.extname(r.filePath));
    if (stem === 'index') addPath(dirToIndexFiles, nodePath.basename(nodePath.dirname(r.filePath)), r.filePath);
  }

  // pyPackageDirToFiles: Python package entries (`pkg/__init__.py` under `pkg`).
  // Kept apart from dirToIndexFiles so other languages' stem lookups (Go
  // qualifier targets are not language-filtered) see exactly what they did.
  const pyPackageDirToFiles = globalIndex?.pyPackageDirToFiles
    ? new Map<string, string[]>(globalIndex.pyPackageDirToFiles)
    : new Map<string, string[]>();
  for (const r of batchSummaries) {
    if (nodePath.extname(r.filePath) !== '.py' || nodePath.basename(r.filePath, '.py') !== '__init__') continue;
    addPath(pyPackageDirToFiles, nodePath.basename(nodePath.dirname(r.filePath)), r.filePath);
  }

  // Relative imports must be resolved against the importing file's directory.
  // Keep a normalized path lookup so they do not fall back to a same-named file
  // elsewhere in the repository.
  const normalizedPathToFiles = new Map<string, string[]>();
  const normalizedPathKey = (filePath: string): string => {
    const normalized = nodePath.posix.normalize(filePath.replace(/\\/g, '/'));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const addIndexedPath = (filePath: string): void => {
    const normalized = normalizedPathKey(filePath);
    const files = normalizedPathToFiles.get(normalized) ?? [];
    if (!files.includes(filePath)) files.push(filePath);
    normalizedPathToFiles.set(normalized, files);
  };
  for (const files of stemToFiles.values()) {
    for (const filePath of files) addIndexedPath(filePath);
  }
  for (const files of dirToIndexFiles.values()) {
    for (const filePath of files) addIndexedPath(filePath);
  }

  // packageToFiles: seed from global index, then add batch entries.
  // e.g. "ix.memory.model" → all .scala files under .../ix/memory/model/
  const packageToFiles = globalIndex
    ? new Map<string, string[]>(globalIndex.packageToFiles)
    : new Map<string, string[]>();
  for (const r of batchSummaries) {
    const ext = nodePath.extname(r.filePath);
    if (ext !== '.scala' && ext !== '.java') continue;
    const dir = nodePath.dirname(r.filePath);
    const parts = dir.split(/[/\\]/);
    const maxDepth = Math.min(8, parts.length);
    for (let i = parts.length - 1; i >= parts.length - maxDepth; i--) {
      addPath(packageToFiles, parts.slice(i).join('.'), r.filePath);
    }
  }

  // goPkgDirToFiles / goPkgPathToFiles: seed from global index, then add batch entries.
  const goPkgDirToFiles = globalIndex
    ? new Map<string, string[]>(globalIndex.goPkgDirToFiles)
    : new Map<string, string[]>();
  const goPkgPathToFiles = globalIndex
    ? new Map<string, string[]>(globalIndex.goPkgPathToFiles)
    : new Map<string, string[]>();
  for (const r of batchSummaries) {
    if (nodePath.extname(r.filePath) !== '.go') continue;
    addPath(goPkgDirToFiles, nodePath.basename(nodePath.dirname(r.filePath)), r.filePath);
    const parts = nodePath.dirname(r.filePath).replace(/\\/g, '/').split('/').filter(Boolean);
    const maxDepth = Math.min(8, parts.length);
    for (let i = parts.length - 1; i >= parts.length - maxDepth; i--) {
      addPath(goPkgPathToFiles, parts.slice(i).join('/'), r.filePath);
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────

  function normalizeImportTarget(modName: unknown): string {
    if (typeof modName === 'string') return modName;
    if (modName == null) return '';
    return String(modName);
  }

  /** Resolve a module name to matching file paths in the batch. */
  function modNameToFiles(modName: unknown, excludeFp: string): string[] {
    const normalizedModName = normalizeImportTarget(modName);
    if (!normalizedModName) return [];
    const fps: string[] = [];
    // Strip leading non-word chars for bare aliases: '@components' → 'components'
    const candidates = [normalizedModName];
    const stripped = normalizedModName.replace(/^[^a-zA-Z0-9_]+/, '');
    if (stripped && stripped !== normalizedModName) candidates.push(stripped);
    // Strip file extensions so "explain.js" resolves to the "explain" stem
    // (TS/JS ESM imports use .js extensions that map to .ts source files)
    // Only the SAS extension is case-insensitive (real SAS uses .sas/.SAS
    // interchangeably). Keeping the rest case-sensitive avoids stripping
    // uppercase .C/.H (legitimate C++ source) or .TS/.JAVA across languages.
    const noExt = normalizedModName.replace(/\.(js|ts|mjs|cjs|jsx|tsx|py|scala|java|c|cc|cpp|cxx|h|hh|hpp|hxx|[Ss][Aa][Ss])$/, '');
    if (noExt !== normalizedModName && noExt && !candidates.includes(noExt)) candidates.push(noExt);
    const pathBasename = nodePath.posix.basename(normalizedModName);
    if (pathBasename && !candidates.includes(pathBasename)) candidates.push(pathBasename);
    const pathBasenameNoExt = nodePath.posix.basename(noExt);
    if (pathBasenameNoExt && !candidates.includes(pathBasenameNoExt)) candidates.push(pathBasenameNoExt);
    // For dotted paths (Scala/Java: 'ix.memory.model.Edge'), also try last segment
    const lastDot = normalizedModName.lastIndexOf('.');
    if (lastDot !== -1) {
      const lastSegment = normalizedModName.slice(lastDot + 1);
      if (lastSegment && !candidates.includes(lastSegment)) candidates.push(lastSegment);
    }
    for (const cand of candidates) {
      for (const fp of stemToFiles.get(cand) ?? []) {
        if (fp !== excludeFp) fps.push(fp);
      }
      for (const fp of dirToIndexFiles.get(cand) ?? []) {
        if (fp !== excludeFp) fps.push(fp);
      }
    }
    // Package-path wildcard resolution (Scala/Java): "ix.memory.model" → all files in that dir
    for (const fp of packageToFiles.get(normalizedModName) ?? []) {
      if (fp !== excludeFp && !fps.includes(fp)) fps.push(fp);
    }
    // Go package directory resolution: "etcdserver" → all .go files in .../etcdserver/
    // The last segment of a Go import path is the package directory name, not a file stem.
    for (const fp of goPkgDirToFiles.get(normalizedModName) ?? []) {
      if (fp !== excludeFp && !fps.includes(fp)) fps.push(fp);
    }
    const slashParts = normalizedModName.replace(/\\/g, '/').split('/').filter(Boolean);
    const maxSlashDepth = Math.min(8, slashParts.length);
    for (let i = 0; i < maxSlashDepth; i++) {
      const suffix = slashParts.slice(slashParts.length - 1 - i).join('/');
      for (const fp of goPkgPathToFiles.get(suffix) ?? []) {
        if (fp !== excludeFp && !fps.includes(fp)) fps.push(fp);
      }
    }
    return fps;
  }

  function goImportSuffixes(modName: unknown): string[] {
    const normalizedModName = normalizeImportTarget(modName);
    if (!normalizedModName) return [];
    const parts = normalizedModName.replace(/\\/g, '/').split('/').filter(Boolean);
    const suffixes: string[] = [];
    const maxDepth = Math.min(8, parts.length);
    for (let i = 0; i < maxDepth; i++) {
      suffixes.push(parts.slice(parts.length - 1 - i).join('/'));
    }
    return suffixes;
  }

  function pickGoPackageAnchor(files: string[]): string | null {
    if (files.length === 0) return null;
    const nonTestFiles = files.filter(fp => !fp.endsWith('_test.go'));
    const pool = nonTestFiles.length > 0 ? nonTestFiles : files;
    const dirName = nodePath.basename(nodePath.dirname(pool[0])).toLowerCase();

    const exactStemMatch = pool.filter(fp => candidateStem(fp) === dirName);
    if (exactStemMatch.length === 1) return exactStemMatch[0];

    const ranked = [...pool].sort((a, b) => {
      const aSummary = summaries.get(a);
      const bSummary = summaries.get(b);
      const aImports = aSummary?.imports.length ?? 0;
      const bImports = bSummary?.imports.length ?? 0;
      if (aImports !== bImports) return bImports - aImports;

      // Fall back to the index's symbol count for a file with no summary.
      // fileQKeys is seeded from buildGlobalResolutionIndex, so substantive
      // files like instance.go score higher than package-doc stubs like doc.go
      // (which only has the package name).
      const aEntities = aSummary?.entityCount ?? fileQKeys.get(a)?.size ?? 0;
      const bEntities = bSummary?.entityCount ?? fileQKeys.get(b)?.size ?? 0;
      if (aEntities !== bEntities) return bEntities - aEntities;

      return a.localeCompare(b);
    });
    return ranked[0] ?? null;
  }

  function narrowGoImportCandidates(
    srcFilePath: string,
    modName: unknown,
    importMatches: string[],
    pickFromSingleDir: (files: string[]) => string[],
  ): string[] {
    const suffixes = goImportSuffixes(modName);
    const scored = importMatches.map(fp => {
      const dirPath = nodePath.dirname(fp).replace(/\\/g, '/');
      let bestSuffixLen = -1;
      for (const suffix of suffixes) {
        if (dirPath === suffix || dirPath.endsWith(`/${suffix}`)) {
          if (suffix.length > bestSuffixLen) bestSuffixLen = suffix.length;
        }
      }
      return { fp, bestSuffixLen };
    });

    const bestSuffixLen = Math.max(...scored.map(item => item.bestSuffixLen));
    const narrowed = bestSuffixLen >= 0
      ? scored.filter(item => item.bestSuffixLen === bestSuffixLen).map(item => item.fp)
      : importMatches;

    const dirGroups = new Map<string, string[]>();
    for (const fp of narrowed) {
      const key = nodePath.dirname(fp).replace(/\\/g, '/');
      const list = dirGroups.get(key) ?? [];
      list.push(fp);
      dirGroups.set(key, list);
    }

    if (dirGroups.size === 1) return pickFromSingleDir([...dirGroups.values()][0]);
    return narrowed;
  }

  // An import targets a file in a compatible language. modNameToFiles matches by
  // stem alone, so without this a Python `import select` would resolve to a Rust
  // `select.rs` (observed in cross-language co-ingest). Some languages are one
  // family: JS+TS (TS imports JS/.d.ts) and C+C++ (a .h header is shared, and
  // parseFile's content-based detection labels the same .h as `c` or `cpp`
  // depending on whether it holds a struct or a class — so a C++ file including a
  // C-classified header must still resolve). Everything else must match exactly.
  const langFamily = (l: SupportedLanguages): string => {
    if (l === SupportedLanguages.JavaScript || l === SupportedLanguages.TypeScript) return 'jsts';
    if (l === SupportedLanguages.C || l === SupportedLanguages.CPlusPlus) return 'c';
    return l;
  };
  const importLanguageCompatible = (src: SupportedLanguages, dst: SupportedLanguages | undefined | null): boolean => {
    if (dst == null || src === dst) return true;
    return langFamily(src) === langFamily(dst);
  };

  function relativeImportTarget(srcFilePath: string, srcLanguage: SupportedLanguages, importRaw: unknown): string | null {
    if (typeof importRaw !== 'string') return null;
    const sourceDir = nodePath.posix.dirname(srcFilePath.replace(/\\/g, '/'));

    if (
      (srcLanguage === SupportedLanguages.JavaScript || srcLanguage === SupportedLanguages.TypeScript) &&
      (importRaw.startsWith('./') || importRaw.startsWith('../'))
    ) {
      // Bundlers use query/hash suffixes to select loaders or virtual variants;
      // the on-disk module path is the portion before that URL metadata.
      const queryIndex = importRaw.indexOf('?');
      const fragmentIndex = importRaw.indexOf('#');
      const suffixIndex = queryIndex === -1
        ? fragmentIndex
        : fragmentIndex === -1 ? queryIndex : Math.min(queryIndex, fragmentIndex);
      const pathSpecifier = suffixIndex === -1 ? importRaw : importRaw.slice(0, suffixIndex);
      return nodePath.posix.normalize(nodePath.posix.join(sourceDir, pathSpecifier));
    }

    if (srcLanguage === SupportedLanguages.Python && importRaw.startsWith('.')) {
      const dots = importRaw.match(/^\.+/)?.[0].length ?? 0;
      let packageDir = sourceDir;
      for (let i = 1; i < dots; i++) packageDir = nodePath.posix.dirname(packageDir);
      const modulePath = importRaw.slice(dots).replace(/\./g, '/');
      return nodePath.posix.normalize(nodePath.posix.join(packageDir, modulePath));
    }

    return null;
  }

  function resolveRelativeImportTargets(
    srcFilePath: string,
    srcLanguage: SupportedLanguages,
    importRaw: unknown,
  ): string[] | null {
    const target = relativeImportTarget(srcFilePath, srcLanguage, importRaw);
    if (target === null) return null;

    const candidatePaths: string[] = [];
    if (srcLanguage === SupportedLanguages.Python) {
      if (target.endsWith('.py')) {
        candidatePaths.push(target);
      } else {
        candidatePaths.push(nodePath.posix.join(target, '__init__.py'), `${target}.py`);
      }
    } else {
      const extension = nodePath.posix.extname(target).toLowerCase();
      const base = extension.length > 0 ? target.slice(0, -extension.length) : target;
      const addSourceVariants = (pathBase: string): void => {
        const suffixes = srcLanguage === SupportedLanguages.JavaScript
          ? ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.d.ts']
          : ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
        for (const suffix of suffixes) {
          candidatePaths.push(`${pathBase}${suffix}`);
        }
      };

      if (extension.length === 0) {
        addSourceVariants(target);
        addSourceVariants(nodePath.posix.join(target, 'index'));
      } else if (extension === '.js') {
        const suffixes = srcLanguage === SupportedLanguages.JavaScript
          ? ['.js', '.ts', '.tsx', '.d.ts']
          : ['.ts', '.tsx', '.d.ts', '.js'];
        for (const suffix of suffixes) candidatePaths.push(`${base}${suffix}`);
      } else if (extension === '.jsx') {
        const suffixes = srcLanguage === SupportedLanguages.JavaScript
          ? ['.jsx', '.tsx', '.d.ts']
          : ['.tsx', '.d.ts', '.jsx'];
        for (const suffix of suffixes) candidatePaths.push(`${base}${suffix}`);
      } else if (extension === '.mjs' || extension === '.cjs') {
        // `.mts` compiles to `.mjs` and `.cts` to `.cjs`, as `.ts` does to `.js`.
        const sourceExt = extension === '.mjs' ? '.mts' : '.cts';
        const suffixes = srcLanguage === SupportedLanguages.JavaScript
          ? [extension, sourceExt]
          : [sourceExt, extension];
        for (const suffix of suffixes) candidatePaths.push(`${base}${suffix}`);
      } else {
        candidatePaths.push(target);
        // A dot in the last segment is not always an extension: `./account.store`
        // names `account.store.ts`, as `./accountStore` names `accountStore.ts`.
        // Tried after the literal path, so a tracked file of that exact name wins.
        addSourceVariants(target);
        addSourceVariants(nodePath.posix.join(target, 'index'));
      }
      // A path into build output (`../pkg/dist/x.js`, typical of a dynamic
      // import of a sibling package's compiled module) names a file that is
      // not tracked; its source is the same path under `src/`. Tried only
      // after every direct candidate, so a tracked `dist/` file still wins.
      // Mirrors `sourceForms` in ix-cli's explain/text-references.ts, but uses
      // the dist segment nearest the file: that is the package's outDir.
      // Not from a file inside that same dist/ tree: build output importing its
      // own siblings (a tracked `dist/x.d.ts` importing `./y.ts`) depends on the
      // sibling build file, not on src/, and mapping it would add an edge from
      // every such file into src/.
      const lastDist = target.lastIndexOf('/dist/');
      const distAt = lastDist !== -1 ? lastDist + 1 : target.startsWith('dist/') ? 0 : -1;
      const distPrefix = distAt !== -1 ? `${target.slice(0, distAt)}dist/` : undefined;
      if (distPrefix !== undefined && !srcFilePath.replace(/\\/g, '/').startsWith(distPrefix)) {
        const srcPrefix = `${target.slice(0, distAt)}src/`;
        for (const candidatePath of [...candidatePaths]) {
          if (candidatePath.startsWith(distPrefix)) {
            candidatePaths.push(srcPrefix + candidatePath.slice(distPrefix.length));
          }
        }
      }
    }

    for (const candidatePath of candidatePaths) {
      const matches = (normalizedPathToFiles.get(normalizedPathKey(candidatePath)) ?? [])
        .filter(filePath => normalizedPathKey(filePath) !== normalizedPathKey(srcFilePath));
      if (matches.length > 0) return matches;
    }
    return [];
  }

  // Python files whose normalized path ends in `suffix` (`a/b/c.py` or
  // `a/b/c/__init__.py`): the candidates are the files with that stem, or the
  // package entries under a directory of that name, so no extra index is built.
  function pythonFilesBySuffix(suffix: string, name: string, isPackage: boolean): string[] {
    const candidates = (isPackage ? pyPackageDirToFiles : stemToFiles).get(name) ?? [];
    return candidates.filter(fp => {
      const key = normalizedPathKey(fp);
      return key === suffix || key.endsWith(`/${suffix}`);
    });
  }

  /**
   * Python absolute module `a.b.c` -> the files it can name: `a/b/c.py` or
   * `a/b/c/__init__.py` below some source root. Matched on the full module
   * path, so `from pkg.sub.mod import f` no longer means "any mod.py".
   *   - One file matches: that file.
   *   - Several (two packages named `a.b` in a monorepo): the one under the
   *     deepest source root that contains the importing file. When no root
   *     contains it, or the deepest tie, all of them, which the callers treat
   *     as ambiguous (never the longest shared prefix: that binds a sibling
   *     copy, e.g. `tests/fixtures/pkg`, over the real package).
   *   - None: today's stem matching (`modNameToFiles`), so nothing that
   *     resolved before stops resolving. Not when `strict` (an aliased
   *     `import a.b as m`, which was never resolved before): then none, so
   *     `import torch.nn as nn` does not bind a local `nn.py`.
   * A module and a package of one name under one root (`a/b.py` beside
   * `a/b/__init__.py`): the package, as Python's import system picks it.
   * An undotted name keeps its stem match; only when no Python file has that
   * stem does it name a package, `name/__init__.py`, and then only one under
   * a source root that contains the importing file (the deepest), so a
   * nested `myapp/logging/` does not capture `import logging` elsewhere.
   * When `strict` (`import yaml as y`) it gets no stem match: only a module
   * or package under the deepest root that contains the importing file.
   * In both undotted cases a root that is itself a package directory (has an
   * `__init__.py`) does not count, so a package's own `json.py` never stands
   * in for the stdlib `json`.
   * Candidates come from the stem and package maps (`pythonFilesBySuffix`),
   * never a scan, and are memoized per (importing file, module): the
   * transitive tier asks again for every file that imports the importing file.
   */
  const pythonModuleTargetsMemo = new Map<string, string[]>();
  function pythonModuleTargets(srcFilePath: string, modName: string, strict = false): string[] {
    const memoKey = `${srcFilePath}\0${modName}\0${strict ? 's' : ''}`;
    let targets = pythonModuleTargetsMemo.get(memoKey);
    if (!targets) {
      targets = pythonModuleTargetsUncached(srcFilePath, modName, strict);
      pythonModuleTargetsMemo.set(memoKey, targets);
    }
    return targets;
  }
  function pythonModuleTargetsUncached(srcFilePath: string, modName: string, strict: boolean): string[] {
    const isPython = (fp: string): boolean =>
      importLanguageCompatible(SupportedLanguages.Python, fileLanguage.get(fp) ?? languageFromPath(fp));
    const stemMatches = (): string[] => modNameToFiles(modName, srcFilePath).filter(isPython);
    if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(modName)) return stemMatches();
    const parts = modName.split('.');
    const last = parts[parts.length - 1];
    const srcKey = normalizedPathKey(srcFilePath);
    const srcDir = nodePath.posix.dirname(srcKey);
    const srcDirParts = srcDir === '.' ? [] : srcDir.split('/');
    // How many leading directories a match's source root shares with the
    // importing file's directory, and whether the root contains that file.
    const scoreRoot = (root: string): { shared: number; contains: boolean } => {
      const rootParts = root === '' ? [] : root.replace(/\/$/, '').split('/');
      let shared = 0;
      while (shared < rootParts.length && shared < srcDirParts.length && rootParts[shared] === srcDirParts[shared]) shared++;
      return { shared, contains: shared === rootParts.length };
    };
    const collect = (relPath: string, isPackage: boolean): Array<{ fp: string; root: string; isPackage: boolean }> => {
      const suffix = normalizedPathKey(relPath);
      return pythonFilesBySuffix(suffix, last, isPackage)
        .filter(fp => normalizedPathKey(fp) !== srcKey)
        .map(fp => {
          const key = normalizedPathKey(fp);
          return { fp, root: key.slice(0, key.length - suffix.length), isPackage };
        });
    };

    // A package beside a same-named module under one root shadows the module.
    const preferPackages = <T extends { root: string; isPackage: boolean }>(found: T[]): T[] => {
      const packageRoots = new Set(found.filter(m => m.isPackage).map(m => m.root));
      return found.filter(m => m.isPackage || !packageRoots.has(m.root));
    };
    // A directory with its own `__init__.py` is a package, not a source root:
    // under Python 3 absolute imports, `import json` in `myapp/views.py` is the
    // top-level `json`, not `myapp/json.py`.
    const isPackageDir = (root: string): boolean =>
      (normalizedPathToFiles.get(normalizedPathKey(`${root}__init__.py`)) ?? []).length > 0;
    const deepestContaining = (found: Array<{ fp: string; root: string }>): string[] => {
      const containing = found
        .map(m => ({ fp: m.fp, root: m.root, ...scoreRoot(m.root) }))
        .filter(m => m.contains && !isPackageDir(m.root));
      if (containing.length === 0) return [];
      const deepest = Math.max(...containing.map(m => m.shared));
      return containing.filter(m => m.shared === deepest).map(m => m.fp);
    };

    if (parts.length === 1) {
      // `import yaml as y` was never resolved before, so it gets no stem
      // match: only a `yaml.py` / `yaml/__init__.py` under a source root that
      // contains the importing file, where Python could actually find it.
      if (strict) return deepestContaining(preferPackages([...collect(`${last}.py`, false), ...collect(`${last}/__init__.py`, true)]));
      const byStem = stemMatches();
      if (byStem.length > 0) return byStem;
      return deepestContaining(collect(`${last}/__init__.py`, true));
    }

    const modulePath = parts.join('/');
    const found = [...collect(`${modulePath}.py`, false), ...collect(`${modulePath}/__init__.py`, true)];
    const matches = preferPackages(found);
    if (matches.length === 0) return strict ? [] : stemMatches();
    if (matches.length === 1) return [matches[0].fp];

    // Only a root that contains the importing file can win. A shared prefix
    // alone is no evidence: `tests/test_x.py` must not bind a copy under
    // `tests/fixtures/` over the real `src/` package.
    const containing = matches.map(m => ({ fp: m.fp, ...scoreRoot(m.root) })).filter(m => m.contains);
    if (containing.length === 0) return matches.map(m => m.fp);
    const deepest = Math.max(...containing.map(m => m.shared));
    const closest = containing.filter(m => m.shared === deepest);
    return closest.length === 1 ? [closest[0].fp] : matches.map(m => m.fp);
  }

  /**
   * The `__init__.py` of the package a Python `from . import x` (or
   * `from .. import x`) names, when `x` is not a submodule. Such a binding is
   * recorded as `{ pkg: '.x', imported: 'x' }`; the package is the dots alone.
   */
  function pythonRelativePackageInit(srcFilePath: string, binding: ImportBinding): string | undefined {
    const dots = binding.pkg.match(/^\.+/)?.[0];
    if (!dots || binding.pkg !== `${dots}${binding.imported}` || binding.imported.includes('.')) return undefined;
    const packageDir = relativeImportTarget(srcFilePath, SupportedLanguages.Python, dots);
    if (packageDir === null) return undefined;
    const init = normalizedPathKey(nodePath.posix.join(packageDir, '__init__.py'));
    const files = (normalizedPathToFiles.get(init) ?? []).filter(fp => normalizedPathKey(fp) !== normalizedPathKey(srcFilePath));
    return files.length === 1 ? files[0] : undefined;
  }

  function resolveImportTargets(
    srcFilePath: string,
    srcLanguage: SupportedLanguages,
    modName: unknown,
    importRaw?: unknown,
    kind: 'runtime' | 'types' = 'runtime',
    pythonStrict = false,
  ): string[] {
    const configuredMatches =
      (srcLanguage === SupportedLanguages.JavaScript || srcLanguage === SupportedLanguages.TypeScript) &&
      typeof importRaw === 'string' &&
      !importRaw.startsWith('./') &&
      !importRaw.startsWith('../')
        ? opts?.resolveModuleSpecifier?.(srcFilePath, importRaw, kind)
        : undefined;
    const indexedConfiguredMatches = configuredMatches?.flatMap(filePath =>
      normalizedPathToFiles.get(normalizedPathKey(filePath)) ?? []
    ).filter(filePath => normalizedPathKey(filePath) !== normalizedPathKey(srcFilePath));
    // fileLanguage only covers the current parse batch; cross-batch candidates
    // come from the global stem index, so fall back to the extension-derived
    // language (always available) — otherwise an undefined dst language would
    // slip cross-language matches (e.g. a Python import -> a Rust/Elixir file).
    // A Python module specifier (an `import` / `from … import` source, or a
    // binding's package) matches by full module path. A bare imported name
    // (`from pkg import f` -> `f`, no importRaw) keeps the stem match.
    const pythonModule = srcLanguage === SupportedLanguages.Python && typeof importRaw === 'string';
    const importMatches = (configuredMatches === undefined
      ? resolveRelativeImportTargets(srcFilePath, srcLanguage, importRaw)
        ?? (pythonModule ? pythonModuleTargets(srcFilePath, normalizeImportTarget(modName), pythonStrict) : modNameToFiles(modName, srcFilePath))
      : indexedConfiguredMatches ?? [])
      .filter(fp => importLanguageCompatible(srcLanguage, fileLanguage.get(fp) ?? languageFromPath(fp)));
    if (srcLanguage !== SupportedLanguages.Go || importMatches.length <= 1) return importMatches;
    return narrowGoImportCandidates(srcFilePath, modName, importMatches, files => {
      const anchor = pickGoPackageAnchor(files);
      return anchor ? [anchor] : [];
    });
  }

  function resolveImportQualifierTargets(srcFilePath: string, srcLanguage: SupportedLanguages, modName: unknown, pythonStrict = false): string[] {
    if (srcLanguage === SupportedLanguages.Python) return pythonModuleTargets(srcFilePath, normalizeImportTarget(modName), pythonStrict);
    const importMatches = modNameToFiles(modName, srcFilePath);
    if (srcLanguage !== SupportedLanguages.Go || importMatches.length <= 1) return importMatches;
    return narrowGoImportCandidates(srcFilePath, modName, importMatches, files => files);
  }

  function tokenizeSymbolParts(value: string): string[] {
    return value
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .replace(/[^a-zA-Z0-9]+/g, ' ')
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
  }

  const GENERIC_RESOLUTION_TOKENS = new Set([
    'run', 'job', 'file', 'files', 'table', 'tables', 'output', 'outputs',
    'input', 'inputs', 'background',
  ]);

  function candidateStem(filePath: string): string {
    return nodePath.basename(filePath, nodePath.extname(filePath)).toLowerCase();
  }

  function pickCallerAlignedCandidate(
    matches: string[],
    srcName: string,
    dstName: string,
  ): { chosen: string | null; best: Array<{ fp: string; overlap: number }> } | null {
    if (matches.length === 0) return null;
    const srcTokens = new Set(
      tokenizeSymbolParts(srcName).filter(token => !GENERIC_RESOLUTION_TOKENS.has(token)),
    );
    const overlapScores = matches.map(fp => {
      const qKeys = fileQKeys.get(fp)?.get(dstName) ?? [];
      const candidateTokens = new Set<string>(tokenizeSymbolParts(candidateStem(fp)));
      for (const qKey of qKeys) {
        for (const token of tokenizeSymbolParts(qKey)) candidateTokens.add(token);
      }
      let overlap = 0;
      for (const token of candidateTokens) {
        if (!GENERIC_RESOLUTION_TOKENS.has(token) && srcTokens.has(token)) overlap++;
      }
      return { fp, overlap };
    });
    const maxOverlap = Math.max(...overlapScores.map(x => x.overlap));
    if (maxOverlap <= 0) return null;
    const bestMatches = overlapScores.filter(x => x.overlap === maxOverlap);
    return {
      chosen: bestMatches.length === 1 ? bestMatches[0].fp : null,
      best: bestMatches,
    };
  }

  function narrowCCandidates(
    matches: string[],
    srcFilePath: string,
    srcLanguage: SupportedLanguages,
    srcName: string,
    dstName: string,
  ): string[] {
    if (matches.length <= 1) return matches;

    // C# partial class narrowing: multiple files may define the same class via
    // partial class (e.g. JsonReader.cs + JsonReader.Async.cs both define JsonReader).
    // Prefer the canonical file whose stem exactly matches the destination class name
    // over variant files that have additional dot-segments in the stem.
    if (srcLanguage === SupportedLanguages.CSharp) {
      const dstNameLower = dstName.toLowerCase();
      const canonicalMatches = matches.filter(fp => candidateStem(fp) === dstNameLower);
      if (canonicalMatches.length === 1) return canonicalMatches;
    }

    if (srcLanguage === SupportedLanguages.Java || srcLanguage === SupportedLanguages.SAS) {
      const srcParts = srcFilePath.replace(/\\/g, '/').split('/');
      const withProximity = matches.map(fp => {
        const fpParts = fp.replace(/\\/g, '/').split('/');
        let common = 0;
        while (common < srcParts.length && common < fpParts.length && srcParts[common] === fpParts[common]) {
          common++;
        }
        return { fp, common };
      });
      const maxCommon = Math.max(...withProximity.map(x => x.common));
      const proximityMatches = withProximity.filter(x => x.common === maxCommon).map(x => x.fp);
      if (proximityMatches.length === 1) return proximityMatches;
    }

    if (srcLanguage !== SupportedLanguages.C && srcLanguage !== SupportedLanguages.CPlusPlus) return matches;

    let narrowed = matches;
    const implExts = ['.c', '.cpp', '.cc', '.cxx'];
    const implMatches = narrowed.filter(fp => implExts.some(ext => fp.endsWith(ext)));
    if (implMatches.length === 1) narrowed = implMatches;

    if (narrowed.length <= 1) return narrowed;

    const srcParts = srcFilePath.replace(/\\/g, '/').split('/');
    const withProximity = narrowed.map(fp => {
      const fpParts = fp.replace(/\\/g, '/').split('/');
      let common = 0;
      while (common < srcParts.length && common < fpParts.length && srcParts[common] === fpParts[common]) {
        common++;
      }
      return { fp, common };
    });
    const maxCommon = Math.max(...withProximity.map(x => x.common));
    const proximityMatches = withProximity.filter(x => x.common === maxCommon).map(x => x.fp);
    if (proximityMatches.length === 1) return proximityMatches;

    const callerAligned = pickCallerAlignedCandidate(narrowed, srcName, dstName);
    if (callerAligned?.chosen) return [callerAligned.chosen];

    const callerAlignedCandidates = pickCallerAlignedCandidate(matches, srcName, dstName);
    if (callerAlignedCandidates?.best) {
      const implAlignedMatches = callerAlignedCandidates.best
        .map(match => match.fp)
        .filter(fp => ['.c', '.cpp', '.cc', '.cxx'].some(ext => fp.endsWith(ext)));
      if (implAlignedMatches.length === 1) return implAlignedMatches;
    }

    return narrowed;
  }

  // Receiver types resolve exact members, in the defining file's import context
  // as well (factory returns and inheritance).
  // A Go qualifier names an aliased import, or an unaliased one by its last path element.
  function goImportForQualifier(summary: FileSummary | undefined, qualifier: string): string | undefined {
    const aliased = summary?.importAliases?.[qualifier];
    if (aliased) return aliased;
    const named = [...new Set((summary?.imports ?? []).map(imp => imp.dstName)
      .filter(dst => dst.split('/').pop() === qualifier))];
    return named.length === 1 ? named[0] : undefined;
  }
  /**
   * The names a Scala file's imports bring into scope. Imports are summarized
   * as written per selector: `a.b.X`, `a.b` (from `a.b._`), and from braces or
   * Scala 3 `a.b.X => Y` / `a.b.X as Y` (renamed), `a.b.X => _` (hidden),
   * `a.b._` / `a.b.*` (wildcard).
   */
  function scalaImportScope(summary: FileSummary | undefined): {
    named: Map<string, string[]>; wildcards: Set<string>; excluded: Set<string>;
  } {
    const named = new Map<string, string[]>();
    const wildcards = new Set<string>();
    const excluded = new Set<string>();
    const bind = (local: string, fq: string) => named.set(local, [...(named.get(local) ?? []), fq]);
    for (const { dstName } of summary?.imports ?? []) {
      const renamed = /^(\S+?)\s*=>\s*(\S+)$/.exec(dstName) ?? /^(\S+)\s+as\s+(\S+)$/.exec(dstName);
      if (renamed) {
        // The original name is not imported, not even by a wildcard beside it.
        excluded.add(renamed[1]);
        if (renamed[2] !== '_') bind(renamed[2], renamed[1]);
        continue;
      }
      if (dstName.endsWith('._') || dstName.endsWith('.*')) {
        wildcards.add(dstName.slice(0, -2));
        continue;
      }
      // `a.b.X`, or the package of a top-level wildcard (`import a.b._`).
      wildcards.add(dstName);
      if (dstName.includes('.')) bind(dstName.slice(dstName.lastIndexOf('.') + 1), dstName);
    }
    return { named, wildcards, excluded };
  }
  function findReceiverProviders(context: string, rawType: string): Array<{ fp: string; type: string }> {
    const summary = summaries.get(context);
    const language = summary?.language ?? languageFromPath(context);
    if (language === SupportedLanguages.PHP) return phpReceiverProviders(context, summary, rawType);
    const parts = rawType.split('.');
    let type = parts.pop()!;
    if (language === SupportedLanguages.Scala) {
      const candidates = (symbolToFiles.get(type) ?? []).filter(fp => summaries.get(fp)?.language === language);
      if (parts.length) return candidates.filter(fp => summaries.get(fp)?.receiverPackage === parts.join('.')).map(fp => ({ fp, type }));
      const scope = scalaImportScope(summary);
      // An explicit import binds the name, renamed (`{Target => T}`) or not, to
      // that type only: never a same-named type of this package.
      const named = scope.named.get(type);
      if (named) {
        return named.flatMap(fq => {
          const dot = fq.lastIndexOf('.');
          const original = fq.slice(dot + 1);
          return (symbolToFiles.get(original) ?? [])
            .filter(fp => summaries.get(fp)?.language === language && dot > 0 && summaries.get(fp)?.receiverPackage === fq.slice(0, dot))
            .map(fp => ({ fp, type: original }));
        });
      }
      if (fileHasSymbol.get(context)?.has(type)) return [{ fp: context, type }];
      // Otherwise only a type in scope: this package's, or a wildcard-imported
      // package's (`import p._` is summarized as `p`) unless the import renamed
      // or hid it (`{Target => T, _}`, `{Target => _, _}`). Never a same-named
      // type elsewhere, which is how `Option` would land on an unrelated class.
      return candidates.filter(fp => {
        const pkg = summaries.get(fp)?.receiverPackage;
        if (pkg === summary?.receiverPackage) return true;
        return pkg !== undefined && scope.wildcards.has(pkg) && !scope.excluded.has(`${pkg}.${type}`);
      }).map(fp => ({ fp, type }));
    }
    if (language === SupportedLanguages.Java) return javaReceiverProviders(context, summary, parts, type);
    const binding = importBindingsByLocal.get(context)?.get(type);
    // A same-named declaration in the importing file can only be a nested
    // shadow (a `namespace` class); without scope facts, guess neither.
    if (binding && parts.length === 0 && fileHasSymbol.get(context)?.has(type)) return [];
    if (binding && parts.length === 0) {
      const files = resolveImportTargets(context, language!, binding.pkg, binding.pkg, 'types');
      type = binding.imported === 'default'
        ? (files.length === 1 ? filePublicNames.get(files[0])?.get('default') ?? type : type)
        : binding.imported;
      return files.filter(fp => fileHasSymbol.get(fp)?.has(type)).map(fp => ({ fp, type }));
    }
    if (parts.length && language === SupportedLanguages.Go) {
      const prefix = parts.join('.');
      const alias = goImportForQualifier(summary, prefix);
      if (!alias) return [];
      return resolveImportQualifierTargets(context, language, alias)
        .filter(fp => fileHasSymbol.get(fp)?.has(type)).map(fp => ({ fp, type }));
    }
    // A namespace-qualified TS type must not degrade to an unrelated bare type.
    if (parts.length && language === SupportedLanguages.TypeScript) return [];
    if (!parts.length && fileHasSymbol.get(context)?.has(type)) return [{ fp: context, type }];
    // TypeScript: a type neither defined here nor imported is a global or
    // library type (`Map`, `Response`), never a same-named class elsewhere.
    if (language !== SupportedLanguages.Go) return [];
    const compatible = (fp: string): boolean => importLanguageCompatible(language, fileLanguage.get(fp) ?? languageFromPath(fp));
    return (symbolToFiles.get(type) ?? []).filter(compatible)
      .filter(fp => goPackageKey(fp) === goPackageKey(context)).map(fp => ({ fp, type }));
  }

  /**
   * A PHP class name as `context` sees it, by exact FQCN. It is a type this
   * file declares, one a `use` imports, else the same name in this file's
   * namespace. `\App\Base` names itself. A name the repo does not define (a
   * framework base class) has no provider. Neither does a name this cannot
   * place, which is a relative `Models\Base`, any name in a file whose types
   * span several namespaces, or an unbound name in a file whose summary has an
   * alias but not the name it binds (written before importLocal), since it may
   * be that alias.
   */
  function phpReceiverProviders(context: string, summary: FileSummary | undefined, rawType: string): Array<{ fp: string; type: string }> {
    const typesOf = (fqcn: string) => (phpFqcnToTypes.get(fqcn.toLowerCase()) ?? []).map(entry => ({ fp: entry.filePath, type: entry.typeName }));
    if (rawType.startsWith('\\')) return typesOf(trimPhpNamespace(rawType));
    if (rawType.includes('\\') || !summary) return [];
    const local = rawType.toLowerCase();
    const declared = (summary.phpTypes ?? []).filter(([, name]) => name.toLowerCase() === local);
    if (declared.length) return [{ fp: context, type: declared[0][1] }];
    const namespaces = new Set((summary.phpTypes ?? []).map(([fqcn]) => fqcn.slice(0, Math.max(0, fqcn.lastIndexOf('\\')))));
    // A file that declares no type is only ever the calling file.
    const namespace = namespaces.size === 1 ? [...namespaces][0] : namespaces.size === 0 ? phpCallerNamespace.get(context) : undefined;
    if (namespace === undefined) return [];
    const multiNamespace = (summary.phpNamespaceBlocks ?? 0) > 1;
    const classImports = summary.imports.filter(i =>
      i.importKind !== 'function' && i.importKind !== 'const'
      && (!multiNamespace || i.importScope === namespace));
    const imported = classImports.filter(i => typeof i.importRaw === 'string')
      .map(i => ({ fqcn: trimPhpNamespace(i.importRaw).toLowerCase(), alias: i.importLocal?.toLowerCase(), aliased: i.importAliased }))
      .filter(i => (i.aliased ? i.alias : i.fqcn.split('\\').pop()) === local)
      .map(i => i.fqcn);
    if (imported.length) return new Set(imported).size === 1 ? typesOf(imported[0]) : [];
    if (classImports.some(i => i.importAliased && !i.importLocal)) return [];
    return typesOf(namespace ? `${namespace}\\${local}` : local);
  }

  /**
   * A Java type name in scope, in the order Java looks: this file, a
   * single-type import, this package, an on-demand import (`import p.*`,
   * summarized as `p`); the last two give top-level types only. The first
   * that has it decides; several files there mean no type. A qualified `p.T` names its package (or `Outer.T` a nested
   * type of a type in scope). Summaries without Java facts have no package,
   * so they provide nothing.
   */
  function javaReceiverProviders(context: string, summary: FileSummary | undefined, parts: string[], type: string): Array<{ fp: string; type: string }> {
    const inPackage = (pkg: string, name: string): string[] => (symbolToFiles.get(name) ?? [])
      .filter(fp => summaries.get(fp)?.language === SupportedLanguages.Java && summaries.get(fp)?.receiverPackage === pkg);
    const named = (fq: string): string[] => {
      const dot = fq.lastIndexOf('.');
      if (dot <= 0) return [];
      const prefix = fq.slice(0, dot);
      const name = fq.slice(dot + 1);
      const direct = inPackage(prefix, name);
      if (direct.length) return direct;
      // `p.Outer.T`: a nested type is declared in its outer type's file.
      const outer = prefix.lastIndexOf('.');
      return outer > 0 ? inPackage(prefix.slice(0, outer), name).filter(fp => fileHasSymbol.get(fp)?.has(prefix.slice(outer + 1))) : [];
    };
    const as = (fps: string[]) => [...new Set(fps)].map(fp => ({ fp, type }));
    if (parts.length) {
      const packaged = named(`${parts.join('.')}.${type}`);
      if (packaged.length || parts.length > 1) return as(packaged);
      const outer = receiverProviders(context, parts[0]);
      return outer.length === 1 && fileHasSymbol.get(outer[0].fp)?.has(type) ? [{ fp: outer[0].fp, type }] : [];
    }
    if (fileHasSymbol.get(context)?.has(type)) return [{ fp: context, type }];
    const imports = (summary?.imports ?? []).map(i => i.dstName);
    // A single-type import shadows the package, even of a type not in the repo.
    const single = imports.filter(fq => fq.endsWith(`.${type}`));
    if (single.length) return as(single.flatMap(named));
    // A package or an on-demand import puts its top-level types in scope, not
    // the types nested in them (`Outer.List` is not `List` to another file).
    const topLevel = (fps: string[]): string[] => fps.filter(fp => fileQKeys.get(fp)?.get(type)?.includes(type));
    const samePackage = summary?.receiverPackage ? topLevel(inPackage(summary.receiverPackage, type)) : [];
    if (samePackage.length) return as(samePackage);
    return as(topLevel(imports.flatMap(pkg => inPackage(pkg, type))));
  }

  // Java: a file's overload table by qualified key. A summary read back from
  // disk may predate the table (or hold anything): then there is none, and
  // every call goes to the first overload as before.
  const javaOverloadTables = new Map<string, Map<string, string[]> | null>();
  function javaOverloadsOf(fp: string, key: string): string[] | undefined {
    let table = javaOverloadTables.get(fp);
    if (table === undefined) {
      const stored: unknown = summaries.get(fp)?.overloads;
      table = null;
      if (Array.isArray(stored)) {
        table = new Map();
        for (const entry of stored) {
          if (Array.isArray(entry) && typeof entry[0] === 'string' && Array.isArray(entry[1]) &&
              entry[1].length > 1 && entry[1].every((s: unknown) => typeof s === 'string')) table.set(entry[0], entry[1]);
        }
      }
      javaOverloadTables.set(fp, table);
    }
    return table?.get(key);
  }

  const receiverProviderCache = new Map<string, Array<{ fp: string; type: string }>>();
  function receiverProviders(context: string, type: string): Array<{ fp: string; type: string }> {
    const key = `${context}\0${type}`;
    if (!receiverProviderCache.has(key)) receiverProviderCache.set(key, findReceiverProviders(context, type));
    return receiverProviderCache.get(key)!;
  }

  // Java: whether the class of the method `key` in `fp` may inherit a method
  // of that name its own overload table does not list (`javaMayInherit`). A
  // supertype is seen when its name resolves to one top-level Java type of the
  // repo. A nested one is not: heritage and members are looked up by a key its
  // simple name does not match, so it would read as declaring nothing.
  const javaInheritCache = new Map<string, JavaInherit>();
  function javaMayInheritMember(fp: string, key: string): JavaInherit {
    const cacheKey = `${fp}\0${key}`;
    let known = javaInheritCache.get(cacheKey);
    if (known === undefined) {
      const dot = key.lastIndexOf('.');
      type JavaType = { fp: string; type: string };
      // Heritage is recorded by a class's simple name.
      const simple = (type: string): string => type.slice(type.lastIndexOf('.') + 1);
      known = javaMayInherit<JavaType>(
        { fp, type: key.slice(0, Math.max(dot, 0)) },
        key.slice(dot + 1),
        child => (summaries.get(child.fp)?.receiverHeritage ?? [])
          .filter(([name]) => name === simple(child.type))
          .map(([, parent]) => {
            if (parent.includes('.')) return undefined;
            const providers = receiverProviders(child.fp, parent);
            if (providers.length !== 1 || summaries.get(providers[0].fp)?.language !== SupportedLanguages.Java) return undefined;
            const qualified = fileQKeys.get(providers[0].fp)?.get(providers[0].type) ?? [];
            return qualified.length > 0 && qualified.every(q => q === providers[0].type) ? providers[0] : undefined;
          }),
        (type, member) => (fileQKeys.get(type.fp)?.get(member) ?? []).includes(`${type.type}.${member}`),
        type => `${type.fp}\0${type.type}`,
      );
      javaInheritCache.set(cacheKey, known);
    }
    return known;
  }
  const goReceiverFiles = new Map<string, string[]>();
  const goPackageKey = (fp: string): string => `${nodePath.dirname(fp)}\0${summaries.get(fp)?.receiverPackage ?? ''}`;
  for (const [fp, summary] of summaries) if (summary.language === SupportedLanguages.Go) {
    const key = goPackageKey(fp);
    const files = goReceiverFiles.get(key) ?? [];
    files.push(fp);
    goReceiverFiles.set(key, files);
  }

  function receiverMembers(context: string, type: string, member: string, seen = new Set<string>()): Array<{ fp: string; key: string }> {
    const providers = receiverProviders(context, type);
    if (providers.length !== 1) return [];
    const { fp, type: name } = providers[0];
    const marker = `${fp}\0${name}`;
    if (seen.has(marker)) return [];
    const nextSeen = new Set(seen).add(marker);
    const key = `${name}.${member}`;
    if (summaries.get(fp)?.language === SupportedLanguages.Go) {
      const targets = (qualifiedToFiles.get(key) ?? [])
        .filter(candidate => summaries.get(candidate)?.language === SupportedLanguages.Go && goPackageKey(candidate) === goPackageKey(fp))
        .flatMap(candidate => (fileQKeys.get(candidate)?.get(member) ?? [])
          .filter(q => q === key).map(() => ({ fp: candidate, key })));
      return targets.length === 1 ? targets : [];
    }
    const php = summaries.get(fp)?.language === SupportedLanguages.PHP;
    const exact = php
      ? phpQualifiedKeys(fp, name, member)
      : (fileQKeys.get(fp)?.get(member) ?? []).filter(q => q === key);
    const java = summaries.get(fp)?.language === SupportedLanguages.Java;
    // Multiple definitions include overloads. Do not guess a signature. Java
    // overloads in one class are one node (one key), so they are one target.
    if (exact.length) return exact.length === 1 || java ? [{ fp, key: exact[0] }] : [];
    const parents = (summaries.get(fp)?.receiverHeritage ?? []).filter(([child]) => child === name);
    if (java || summaries.get(fp)?.language === SupportedLanguages.PHP) {
      // The nearest declaration: the superclass chain (listed first), then
      // each interface in declaration order. PHP lists a class's traits
      // before its superclass, the order PHP itself looks a method up. An
      // abstract PHP method is only what a later parent does not implement.
      let abstract: Array<{ fp: string; key: string }> = [];
      for (const [, parent] of parents) {
        const found = receiverMembers(fp, parent, member, nextSeen);
        if (!java && found.length === 1 && summaries.get(found[0].fp)?.phpAbstractMembers?.includes(found[0].key)) {
          if (!abstract.length) abstract = found;
          continue;
        }
        if (found.length) return found;
      }
      return abstract;
    }
    const inherited = parents.flatMap(([, parent]) => receiverMembers(fp, parent, member, nextSeen));
    const unique = new Map(inherited.map(target => [`${target.fp}\0${target.key}`, target]));
    return [...unique.values()];
  }

  /**
   * PHP `$this->m()` or `$typed->m()` where the receiver's class does not
   * declare `m`. Returns the nearest declaration among its traits and ancestors. A
   * member the class declares itself is left to the tiers that already
   * resolve it.
   */
  function phpInheritedMember(context: string, type: string, member: string): { fp: string; key: string } | undefined {
    const owners = receiverProviders(context, type);
    if (owners.length !== 1 || phpQualifiedKeys(owners[0].fp, owners[0].type, member).length) return;
    const targets = receiverMembers(context, type, member);
    return targets.length === 1 ? targets[0] : undefined;
  }

  /**
   * Java `a.getB().m()`: the receiver after each call in `chain`, from the
   * declared return type of the one method that call resolves to. Stops at the
   * first step that does not resolve or does not return a class type.
   */
  function javaChainReceiver(context: string, type: string, chain: string[]): { context: string; type: string } | undefined {
    let at = { context, type };
    for (const method of chain) {
      const targets = receiverMembers(at.context, at.type, method);
      if (targets.length !== 1) return;
      const { fp, key } = targets[0];
      const returns = new Set((summaries.get(fp)?.receiverFactories ?? []).filter(([fn]) => fn === key).map(([, t]) => t));
      const [returned] = returns;
      // Overloads with different results (or a primitive one) are not guessed.
      if (returns.size !== 1 || !returned) return;
      at = { context: fp, type: returned };
    }
    return at;
  }

  /** The one member a typed CALLS relationship names, if it names exactly one. */
  function typedCallTarget(srcFilePath: string, rel: ParsedRelationship): { fp: string; key: string } | undefined {
    const receiver = rel.receiverType
      ? rel.receiverChain ? javaChainReceiver(srcFilePath, rel.receiverType, rel.receiverChain) : { context: srcFilePath, type: rel.receiverType }
      : factoryReceiver(srcFilePath, rel.receiverFactory!);
    const member = rel.dstName.slice(rel.dstName.lastIndexOf('.') + 1);
    const targets = receiver ? receiverMembers(receiver.context, receiver.type, member) : [];
    return targets.length === 1 ? targets[0] : undefined;
  }

  function factoryReceiver(context: string, factory: string): { context: string; type: string } | undefined {
    const summary = summaries.get(context);
    const language = summary?.language;
    let name = factory;
    let pool = [context];
    if (language === SupportedLanguages.Go) {
      const dot = factory.lastIndexOf('.');
      if (dot >= 0) {
        name = factory.slice(dot + 1);
        const alias = goImportForQualifier(summary, factory.slice(0, dot));
        pool = alias ? resolveImportQualifierTargets(context, language, alias) : [];
      } else pool = goReceiverFiles.get(goPackageKey(context)) ?? [];
    } else {
      const owner = factory.replace(/\.apply$/, '');
      const providers = receiverProviders(context, owner);
      if (providers.length !== 1) return;
      pool = [providers[0].fp];
      name = factory.endsWith('.apply') ? `${providers[0].type}.apply` : providers[0].type;
    }
    const matches = pool.flatMap(fp => (summaries.get(fp)?.receiverFactories ?? [])
      .filter(([fn]) => fn === name).map(([, type]) => ({ context: fp, type })));
    return matches.length === 1 && matches[0].type ? matches[0] : undefined;
  }

  // ── Main resolution loop ───────────────────────────────────────────


  /**
   * The files of `pool` that define `name`, in `pool` order -- what a loop over
   * the pool asking `fileHasSymbol` returns, but walking whichever side is
   * smaller. A source file's import set grows with the repository (a common
   * stem matches more files), and walking it once per call made resolution
   * quadratic.
   */
  function definersIn(pool: Set<string>, order: Map<string, number>, name: string): string[] {
    const definers = symbolToFiles.get(name);
    if (!definers) return [];
    if (definers.length >= pool.size) return [...pool].filter(fp => fileHasSymbol.get(fp)?.has(name));
    return definers.filter(fp => pool.has(fp)).sort((a, b) => order.get(a)! - order.get(b)!);
  }

  /**
   * PHP method names are case-insensitive: `$this->Save()` calls `save()`.
   * The keys in `filePath` for `typeName.member`, in their declared case.
   */
  function phpQualifiedKeys(filePath: string, typeName: string, member: string): string[] {
    const wanted = `${typeName}.${member}`.toLowerCase();
    const memberLower = member.toLowerCase();
    const keys: string[] = [];
    for (const [name, qks] of fileQKeys.get(filePath) ?? []) {
      if (name.toLowerCase() !== memberLower) continue;
      for (const qk of qks) if (qk.toLowerCase() === wanted) keys.push(qk);
    }
    return keys;
  }

  function fileDefinesQualifiedMember(filePath: string, qualifierPart: string, memberPart: string): boolean {
    const qks = fileQKeys.get(filePath)?.get(memberPart) ?? [];
    return qks.includes(`${qualifierPart}.${memberPart}`);
  }

  /**
   * The keys of `name` in a file that belong to a member, not to a
   * module-scope declaration: what a member call that cannot be a module-level
   * function may land on (#1020). That is every `Class.name` key, and the bare
   * key `name` when the file's summary lists it among its bare members (a Rust
   * `impl` function, a JS object-literal method). A file with no summary, or
   * one written before bareMembers existed, counts its bare key too, as before.
   */
  function memberQKeys(filePath: string, name: string): string[] {
    const bare = summaries.get(filePath)?.bareMembers;
    const bareIsMember = bare === undefined || bare.includes(name);
    return [...new Set(fileQKeys.get(filePath)?.get(name) ?? [])].filter(qk => qk !== name || bareIsMember);
  }

  function definesMember(filePath: string, name: string): boolean {
    return memberQKeys(filePath, name).length > 0;
  }

  function soleMemberQKey(filePath: string, name: string): string | null {
    const qks = memberQKeys(filePath, name);
    return qks.length === 1 ? qks[0] : null;
  }

  /**
   * Rust: the files of the module an in-crate path names, seen from
   * `srcFilePath` -- `crate::stats`, `self::stats` (a `mod stats;` of the
   * file), `super::stats`. A module `x` is `x.rs` or `x/mod.rs` in the
   * directory that holds its parent's children: the parent's own directory for
   * `main.rs`, `lib.rs` and `mod.rs`, else the directory named after the parent.
   */
  function rustModuleFiles(srcFilePath: string, modulePath: string): string[] {
    const segments = modulePath.split('::');
    const src = srcFilePath.replace(/\\/g, '/');
    const srcDir = nodePath.posix.dirname(src);
    const indexed = (filePath: string): string[] => normalizedPathToFiles.get(normalizedPathKey(filePath)) ?? [];
    const ownsItsDirectory = /^(main|lib|mod)\.rs$/.test(nodePath.posix.basename(src));
    let dir: string | undefined;
    let i = 1;
    if (segments[0] === 'self') {
      dir = ownsItsDirectory ? srcDir : src.replace(/\.rs$/, '');
    } else if (segments[0] === 'super') {
      dir = ownsItsDirectory ? nodePath.posix.dirname(srcDir) : srcDir;
      for (; segments[i] === 'super'; i++) dir = nodePath.posix.dirname(dir);
    } else if (segments[0] === 'crate') {
      // The crate root is the nearest directory above with a `lib.rs` or `main.rs`.
      for (let up = srcDir, depth = 0; depth < 32; up = nodePath.posix.dirname(up), depth++) {
        if (indexed(`${up}/lib.rs`).length > 0 || indexed(`${up}/main.rs`).length > 0) { dir = up; break; }
        if (up === nodePath.posix.dirname(up)) break;
      }
    }
    if (dir === undefined || i >= segments.length) return [];
    const module = `${dir}/${segments.slice(i).join('/')}`;
    return [...indexed(`${module}.rs`), ...indexed(`${module}/mod.rs`)];
  }

  /**
   * Rust: what `path::member()` calls, given the in-crate path its qualifier
   * stands for -- the function `member` of the module file the path names, or
   * the associated function of a type (the path's last segment) in the module
   * before it. Undefined when the path names neither in exactly one file.
   */
  function rustPathCallTarget(srcFilePath: string, modulePath: string, memberPart: string): { fp: string; key: string } | undefined {
    const functions = rustModuleFiles(srcFilePath, modulePath)
      .filter(fp => (fileQKeys.get(fp)?.get(memberPart) ?? []).includes(memberPart));
    if (functions.length > 0) return functions.length === 1 ? { fp: functions[0], key: memberPart } : undefined;
    const typeAt = modulePath.lastIndexOf('::');
    const typeName = modulePath.slice(typeAt + 2);
    const members = rustModuleFiles(srcFilePath, modulePath.slice(0, typeAt))
      .filter(fp => fileDefinesQualifiedMember(fp, typeName, memberPart));
    return members.length === 1 ? { fp: members[0], key: `${typeName}.${memberPart}` } : undefined;
  }

  /**
   * Python: the files of the module a dotted qualifier names through this
   * file's own imports -- `base` after `from pkg import base` (or
   * `from . import base`), `pkg.base` after `import pkg.base`. An absolute
   * module must match by its whole path, so `from torch import nn` never
   * lands on an in-repo `nn.py`; a relative one is exact already.
   */
  function pythonQualifierModuleFiles(srcFilePath: string, result: FileParseResult, qualifier: string): string[] {
    const [head, ...rest] = qualifier.split('.');
    const tail = rest.length > 0 ? `.${rest.join('.')}` : '';
    const specs: string[] = [];
    const binding = importBindingsByLocal.get(srcFilePath)?.get(head);
    if (binding) {
      specs.push(`${binding.pkg}.${binding.imported}${tail}`);
      // `from . import base` records pkg `.base`: the module is pkg itself.
      if (binding.pkg.replace(/^\.+/, '') === binding.imported) specs.push(`${binding.pkg}${tail}`);
    } else if (result.relationships.some(rel => rel.predicate === 'IMPORTS' && typeof rel.importRaw === 'string' &&
      !rel.importRaw.startsWith('.') && (rel.importRaw === qualifier || rel.importRaw.startsWith(`${qualifier}.`)))) {
      specs.push(qualifier);
    }
    const files = new Set<string>();
    for (const spec of specs) {
      const suffix = `/${spec.replace(/\./g, '/')}`;
      for (const fp of resolveImportTargets(srcFilePath, SupportedLanguages.Python, spec, spec)) {
        const modulePath = `/${fp.replace(/\\/g, '/').replace(/\.py$/, '').replace(/\/__init__$/, '')}`;
        if (spec.startsWith('.') || modulePath.endsWith(suffix)) files.add(fp);
      }
    }
    return [...files];
  }

  /**
   * JS/TS: the in-repo files a module specifier names for a module-qualified
   * base -- a relative path, or what the workspace resolver maps a bare one
   * to. No stem match: `import * as React from 'react'` must not bind an
   * unrelated `src/react.ts`, so an unmapped bare specifier names no files.
   */
  function jsTsModuleSpecFiles(srcFilePath: string, srcLanguage: SupportedLanguages, spec: string): string[] {
    const relative = resolveRelativeImportTargets(srcFilePath, srcLanguage, spec);
    const files = relative ?? (opts?.resolveModuleSpecifier?.(srcFilePath, spec, 'types') ?? [])
      .flatMap(fp => normalizedPathToFiles.get(normalizedPathKey(fp)) ?? []);
    return files.filter(fp =>
      normalizedPathKey(fp) !== normalizedPathKey(srcFilePath) &&
      importLanguageCompatible(srcLanguage, fileLanguage.get(fp) ?? languageFromPath(fp)));
  }

  /**
   * JS/TS: the files of the module a qualifier is bound to -- `ns` after
   * `import * as ns from './base'` or `const ns = require('./base')`, or
   * `import { ns } from './barrel'` where the barrel has
   * `export * as ns from './base'`. Undefined when the qualifier is bound to
   * no module; an external one (`import * as React from 'react'`) has no files.
   */
  function jsTsQualifierModuleFiles(srcFilePath: string, srcLanguage: SupportedLanguages, qualifier: string): string[] | undefined {
    if (qualifier.includes('.')) return undefined;
    const aliasIn = (fp: string, key: string): string | undefined => {
      const aliases = summaries.get(fp)?.importAliases;
      return aliases && Object.hasOwn(aliases, key) ? aliases[key] : undefined;
    };
    const ownSpec = aliasIn(srcFilePath, qualifier);
    if (ownSpec !== undefined) return jsTsModuleSpecFiles(srcFilePath, srcLanguage, ownSpec);
    const binding = importBindingsByLocal.get(srcFilePath)?.get(qualifier);
    if (!binding || binding.imported === 'default') return undefined;
    const files = new Set<string>();
    let bound = false;
    for (const provider of jsTsModuleSpecFiles(srcFilePath, srcLanguage, binding.pkg)) {
      const spec = aliasIn(provider, binding.imported) ?? aliasIn(provider, JS_TS_NAMESPACE_EXPORT_KEY(binding.imported));
      if (spec === undefined) continue;
      bound = true;
      const providerLanguage = summaries.get(provider)?.language ?? srcLanguage;
      for (const fp of jsTsModuleSpecFiles(provider, providerLanguage, spec)) files.add(fp);
    }
    return bound ? [...files] : undefined;
  }

  /**
   * JS/TS: the files a barrel names one hop on -- `models.Base` after
   * `import * as models from './models'` where models/index.ts has
   * `export * from './base'` or `export { Base } from './base'`. The summary
   * keeps re-exports among the barrel's imports, so this hops through both,
   * as the transitive tier does.
   */
  function jsTsReexportedFiles(barrels: string[]): string[] {
    const files = new Set<string>();
    for (const barrel of barrels) {
      const summary = summaries.get(barrel);
      if (!summary) continue;
      for (const rel of summary.imports) {
        if (rel.importVia === 'helper' || rel.importRaw === undefined) continue;
        for (const fp of jsTsModuleSpecFiles(barrel, summary.language, rel.importRaw)) files.add(fp);
      }
    }
    return [...files];
  }

  function sameScopeDefines(result: FileParseResult, srcName: string, dstName: string): boolean {
    const sourceEntities = result.entities.filter(e => e.name === srcName || qualifiedKey(e) === srcName);
    if (sourceEntities.length === 0) return false;
    return result.entities.some(definition =>
      definition.name === dstName && sourceEntities.some(source =>
        definition.lineStart >= source.lineStart && definition.lineEnd <= source.lineEnd,
      ),
    );
  }

  function importedPhpType(srcFilePath: string, rel: ParsedRelationship): {
    entries: Array<{ filePath: string; typeName: string }>;
    memberName?: string;
  } | undefined {
    const imports = phpFqcnImportsByLocal.get(srcFilePath);
    if (rel.predicate === 'IMPORTS') {
      // An import is looked up by the name it binds, never by its dstName (the
      // FQCN tail): `use A\Account as Acct; use B\Account;` must send each
      // IMPORTS edge to its own class, not both to the one binding `Account`.
      const local = phpImportedLocal(rel);
      if (!local || !imports?.has(local)) return undefined;
      const fqcn = imports.get(local);
      return { entries: fqcn ? phpFqcnToTypes.get(fqcn) ?? [] : [] };
    }
    const parts = rel.dstName.split('.');
    if (rel.predicate === 'CALLS' && parts.length === 1 && rel.phpCallKind !== 'constructor') {
      return undefined;
    }
    const local = parts[0].toLowerCase();
    if (!imports?.has(local)) return undefined;
    const fqcn = imports.get(local);
    if (!fqcn) return { entries: [] };
    return {
      entries: phpFqcnToTypes.get(fqcn) ?? [],
      memberName: parts.length > 1 ? parts[parts.length - 1] : undefined,
    };
  }

  const resolved: ResolvedEdge[] = [];

  for (const result of results) {
    const srcFilePath = result.filePath;
    const srcLanguage = result.language;
    const pythonHasRelativeModuleImport = srcLanguage === SupportedLanguages.Python &&
      result.relationships.some(rel => rel.predicate === 'IMPORTS' && rel.importRaw?.startsWith('.'));

    // Build the set of file paths this file explicitly imports.
    const importedFilePaths = new Set<string>();
    // PHP: per imported file, the lower-cased class names this file reaches
    // only through an alias (`use App\Models\Account as Acct;` hides
    // `account`). The file stays in scope for its members (`$a->label()` on an
    // untyped `$a = new Acct()`), but a bare `Account` is App\Account, so the
    // name-based tiers must not match that class by its own name.
    const phpAliasHidden = new Map<string, Set<string>>();
    for (const rel of result.relationships) {
      if (rel.predicate !== 'IMPORTS') continue;
      if (pythonHasRelativeModuleImport && rel.importRaw === undefined) continue;
      const phpType = srcLanguage === SupportedLanguages.PHP
        ? importedPhpType(srcFilePath, rel)
        : undefined;
      if (phpType) {
        for (const entry of phpType.entries) {
          importedFilePaths.add(entry.filePath);
          if (!rel.importAliased) continue;
          const hidden = phpAliasHidden.get(entry.filePath) ?? new Set<string>();
          hidden.add(entry.typeName.toLowerCase());
          phpAliasHidden.set(entry.filePath, hidden);
        }
        continue;
      }
      // A helper-literal import is inferred and binds no names: it becomes an
      // IMPORTS edge below but does not widen call-resolution scope.
      if (rel.importVia === 'helper') continue;
      for (const fp of resolveImportTargets(srcFilePath, srcLanguage, rel.dstName, rel.importRaw, 'runtime', rel.importAliased === true)) {
        importedFilePaths.add(fp);
      }
    }

    const phpHidesName = (fp: string, name: string): boolean =>
      phpAliasHidden.get(fp)?.has(name.toLowerCase()) === true;

    // Build one-hop transitive import set.
    // Handles re-exports: baz.ts → index.ts (re-exports from bar.ts) → bar.ts
    const transitiveFilePaths = new Set<string>();
    for (const fp of importedFilePaths) {
      const fpSummary = summaries.get(fp);
      if (!fpSummary) continue;
      for (const rel of fpSummary.imports) {
        if (rel.importVia === 'helper') continue;
        for (const transitiveFp of resolveImportTargets(fp, fpSummary.language, rel.dstName, rel.importRaw, 'runtime', rel.importAliased === true)) {
          if (!importedFilePaths.has(transitiveFp)) transitiveFilePaths.add(transitiveFp);
        }
      }
    }
    // Position of each file in the two sets, so `definersIn` can return its
    // matches in set order without walking the whole set per relationship.
    const importedOrder = new Map([...importedFilePaths].map((fp, i) => [fp, i]));
    const transitiveOrder = new Map([...transitiveFilePaths].map((fp, i) => [fp, i]));

    const typedCalls = result.receiverTypedCalls?.length ? new Set(result.receiverTypedCalls) : undefined;
    let typedByCall: Map<string, ParsedRelationship[]> | undefined;
    // The node a relationship comes from: overloads share `srcName`.
    const callerKey = (r: ParsedRelationship): string => r.srcIdentityKey ?? r.srcName;
    // The typed relationships of a call's sites: same caller, same member name.
    const typedSites = (caller: string, member: string): ParsedRelationship[] => {
      if (!typedByCall) {
        typedByCall = new Map();
        for (const r of result.relationships) {
          if (r.predicate !== 'CALLS' || !r.receiverType) continue;
          const key = `${callerKey(r)}\0${r.dstName.slice(r.dstName.lastIndexOf('.') + 1)}`;
          const list = typedByCall.get(key);
          if (list) list.push(r); else typedByCall.set(key, [r]);
        }
      }
      return typedByCall.get(`${caller}\0${member}`) ?? [];
    };

    // Java: once a call's name has resolved, by whichever tier, its call
    // shapes pick the overload (#1139). Applied to the edges of one
    // relationship when the loop moves on to the next, so every tier below is
    // covered without each one knowing about overloads.
    let overloadsOf: ParsedRelationship | undefined;
    let overloadsFrom = resolved.length;
    const pickOverloads = (): void => {
      const rel = overloadsOf;
      overloadsOf = undefined;
      if (!rel || overloadsFrom === resolved.length) return;
      for (const edge of resolved.splice(overloadsFrom)) {
        // The caller's own overloads share `srcName`: say which one this is.
        if (rel.srcIdentityKey) edge.srcIdentityKey = rel.srcIdentityKey;
        const signatures = edge.predicate === 'CALLS' && rel.callShapes?.length
          ? javaOverloadsOf(edge.dstFilePath, edge.dstQualifiedKey) : undefined;
        if (!signatures) { resolved.push(edge); continue; }
        const mayInherit = javaMayInheritMember(edge.dstFilePath, edge.dstQualifiedKey);
        for (const index of selectJavaOverloads(signatures, rel.callShapes!, mayInherit)) {
          resolved.push(index === 0 ? edge : { ...edge, dstIdentityKey: `${edge.dstQualifiedKey}(${signatures[index]})` });
        }
      }
    };

    for (const rel of result.relationships) {
      pickOverloads();
      if (rel.predicate !== 'CALLS' && rel.predicate !== 'EXTENDS' && rel.predicate !== 'REFERENCES' && rel.predicate !== 'IMPORTS') continue;
      if (srcLanguage === SupportedLanguages.Java) {
        overloadsOf = rel;
        overloadsFrom = resolved.length;
      }

      // Resolve Scala/Java dotted class imports (e.g. "ix.memory.model.ClaimId")
      // to the actual indexed entity node in the defining file.
      // Uses package-path lookup: extract package ("ix.memory.model") and entity
      // name ("ClaimId"), find files registered under that package, then find
      // the one that defines the entity.
      if (rel.predicate === 'IMPORTS') {
        const phpType = srcLanguage === SupportedLanguages.PHP
          ? importedPhpType(srcFilePath, rel)
          : undefined;
        if (phpType) {
          if (phpType.entries.length === 1) {
            const fp = phpType.entries[0].filePath;
            resolved.push({
              srcFilePath,
              srcName: rel.srcName,
              dstFilePath: fp,
              dstName: rel.dstName,
              dstQualifiedKey: fileEntityName(fp),
              predicate: 'IMPORTS',
              confidence: 0.9,
              tier: 'import',
            });
            stats.resolvedImport++;
          } else if (phpType.entries.length > 1) {
            stats.skippedAmbiguous++;
          }
          continue;
        }
        if (result.language === SupportedLanguages.Scala || result.language === SupportedLanguages.Java) {
          const dstName = rel.dstName;
          const lastDot = dstName.lastIndexOf('.');
          if (lastDot !== -1) {
            const entityName = dstName.slice(lastDot + 1);
            if (entityName && entityName !== '_') {
              const pkgPath = dstName.slice(0, lastDot);
              const pkgFiles = packageToFiles.get(pkgPath) ?? [];
              const matchFiles = pkgFiles.filter(fp => fp !== srcFilePath && fileHasSymbol.get(fp)?.has(entityName));
              if (matchFiles.length === 1) {
                const fp = matchFiles[0];
                const dstQualifiedKey = bestQKey(fileQKeys, fp, entityName);
                if (dstQualifiedKey !== null) {
                  resolved.push({ srcFilePath, srcName: rel.srcName, dstFilePath: fp, dstName, dstQualifiedKey, predicate: 'IMPORTS', confidence: 0.9, tier: 'import' });
                  stats.resolvedImport++;
                  continue;
                }
              }
            }
          }
        }

        const importMatches = pythonHasRelativeModuleImport && rel.importRaw === undefined
          ? []
          : resolveImportTargets(srcFilePath, result.language, rel.dstName, rel.importRaw, 'runtime', rel.importAliased === true);
        // A helper-literal import (`importModule(resolve("../x/dist/y.js"))`) is
        // inferred from a string, so it is kept only when that path names
        // exactly one tracked file — never through the package fallbacks below.
        if (rel.importVia === 'helper' && importMatches.length !== 1) {
          if (importMatches.length > 1) stats.skippedAmbiguous++;
          continue;
        }
        if (importMatches.length === 1) {
          const fp = importMatches[0];
          resolved.push({
            srcFilePath,
            srcName: rel.srcName,
            dstFilePath: fp,
            dstName: rel.dstName,
            dstQualifiedKey: fileEntityName(fp),
            predicate: 'IMPORTS',
            confidence: 0.9,
            tier: 'import',
          });
          stats.resolvedImport++;
          continue;
        } else if (importMatches.length > 1) {
          stats.skippedAmbiguous++;
          continue;
        }
        // importMatches.length === 0: no in-repo file resolves the import.
        // Cross-repo package import (co-ingest): the specifier names another
        // co-ingested member's published package (packageOf), so emit an IMPORTS
        // edge to that member's entry file. This couples genuinely-dependent repos
        // even when the consumer uses a dynamic/property API that resolves no
        // symbol call (e.g. ora -> chalk via `chalk[color]`). Ground truth: the
        // import specifier IS the dependency. Down-weighted by G3 at the map layer;
        // the post-resolution dep gate keeps it (the same import seeds repoDeps).
        // No-op for single-repo (no repoOf/entryFileOf).
        if (repoOf && packageOf && entryFileOf && !(pythonHasRelativeModuleImport && rel.importRaw === undefined)) {
          const srcRepo = repoOf(srcFilePath);
          const mod = typeof rel.importRaw === 'string' ? rel.importRaw : rel.dstName;
          const depRepo = mod ? packageOf(mod) : undefined;
          if (srcRepo !== undefined && depRepo !== undefined && depRepo !== srcRepo) {
            const entryFp = entryFileOf.get(depRepo);
            if (entryFp && entryFp !== srcFilePath) {
              resolved.push({ srcFilePath, srcName: rel.srcName, dstFilePath: entryFp, dstName: rel.dstName, dstQualifiedKey: fileEntityName(entryFp), predicate: 'IMPORTS', confidence: 0.7, tier: 'import' });
              stats.resolvedImport++;
              continue;
            }
          }
        }
        // if dstName is a PascalCase symbol (class/function name captured via
        // import.name from "from X import ClassName"), fall through to Tier 2/3
        // symbol resolution so the edge connects to the actual class node rather than a file.
        if (srcLanguage !== SupportedLanguages.Python || !/^[A-Z]/.test(rel.dstName)) continue;
        // fall through to Tier 1b → Tier 2 → Tier 3 below
      }

      const phpType = srcLanguage === SupportedLanguages.PHP
        ? importedPhpType(srcFilePath, rel)
        : undefined;
      if (phpType) {
        if (phpType.entries.length === 1) {
          const entry = phpType.entries[0];
          const plainName = phpType.memberName ?? entry.typeName;
          const preferredQKey = phpType.memberName
            ? `${entry.typeName}.${phpType.memberName}`
            : entry.typeName;
          // A member the type does not declare is inherited, if anything.
          const inherited = rel.predicate === 'CALLS' && phpType.memberName
            ? phpInheritedMember(entry.filePath, entry.typeName, phpType.memberName)
            : undefined;
          const dstQualifiedKey = inherited?.key ?? bestPhpQKey(fileQKeys, entry.filePath, plainName, preferredQKey);
          if (dstQualifiedKey !== null) {
            resolved.push({
              srcFilePath,
              srcName: rel.srcName,
              dstFilePath: inherited?.fp ?? entry.filePath,
              dstName: rel.dstName,
              dstQualifiedKey,
              predicate: rel.predicate,
              confidence: 0.9,
              tier: 'binding',
              ...(rel.phpCallKind ? { phpCallKind: rel.phpCallKind } : {}),
            });
            stats.resolvedQualifier++;
          }
        } else if (phpType.entries.length > 1) {
          stats.skippedAmbiguous++;
        }
        continue;
      }

      // A typed receiver resolves to its exact member. Otherwise a receiver-only
      // relationship stops here, and any other resolves by its own name below.
      if (rel.predicate === 'CALLS' && (rel.receiverType || rel.receiverFactory)) {
        const target = typedCallTarget(srcFilePath, rel);
        if (target) {
          resolved.push({ srcFilePath, srcName: rel.srcName, dstFilePath: target.fp, dstName: rel.dstName,
            dstQualifiedKey: target.key, predicate: 'CALLS', confidence: 0.95, tier: 'type' });
          stats.resolvedType = (stats.resolvedType ?? 0) + 1;
          continue;
        }
        if (rel.receiverOnly) continue;
      }
      // Java: a static call's receiver names the one class in scope with that
      // name (a class and its constructors share one key, so `bestQKey` is
      // only null for two nested types of that name in one file). A reference that exists only for that receiver stops here when
      // there is none (a JDK class, an ambiguous name). One that is also a type
      // reference resolves by name below, as it does within its own file.
      if (rel.predicate === 'REFERENCES' && rel.receiverType && srcLanguage === SupportedLanguages.Java) {
        const providers = receiverProviders(srcFilePath, rel.receiverType);
        const classKey = providers.length === 1 ? bestQKey(fileQKeys, providers[0].fp, providers[0].type) : null;
        if (classKey !== null && (rel.receiverOnly || providers[0].fp !== srcFilePath)) {
          resolved.push({ srcFilePath, srcName: rel.srcName, dstFilePath: providers[0].fp, dstName: rel.dstName,
            dstQualifiedKey: classKey, predicate: 'REFERENCES', confidence: 0.95, tier: 'type' });
          stats.resolvedType = (stats.resolvedType ?? 0) + 1;
          continue;
        }
        if (rel.receiverOnly) continue;
      }
      // #1020: a call to a parameter or local names nothing another file defines.
      if (rel.predicate === 'CALLS' && rel.localCallee) continue;
      // A member call that cannot be a module-level function (`conn.validate()`
      // on a parameter) is not bound by an import of that name either: only a
      // plain identifier reads the lexical binding.
      // A property some file sets to a module function of that name
      // (propertyReferenceReaches) makes it a plain call again.
      const propertyOptOut = rel.predicate === 'CALLS' && rel.memberCall === true &&
        propertyReferenceReaches(srcLanguage, rel.dstName);
      const memberCall = rel.predicate === 'CALLS' && rel.memberCall === true && !propertyOptOut;
      const origDstName = rel.dstName;
      // Z: resolve a renamed-import call by the provider's public symbol, but keep the
      // ORIGINAL local name on the emitted edge (buildPatchWithResolution maps the edge
      // back to the source call by name). No-op unless this is a renamed-import call.
      const dstName = (rel.predicate === 'CALLS' && !memberCall ? callBindings.get(srcFilePath)?.get(rel.dstName) : undefined) ?? rel.dstName;
      const srcName = rel.srcName;
      const binding = rel.importBinding === false || memberCall
        ? undefined
        : importBindingsByLocal.get(srcFilePath)?.get(origDstName);
      const configuredBindingTargets = binding &&
        (srcLanguage === SupportedLanguages.JavaScript || srcLanguage === SupportedLanguages.TypeScript) &&
        !binding.pkg.startsWith('./') &&
        !binding.pkg.startsWith('../')
          ? opts?.resolveModuleSpecifier?.(
              srcFilePath,
              binding.pkg,
              rel.predicate === 'CALLS' ? 'runtime' : 'types',
            )
          : undefined;

      // Tier 1: same-file — already correct in buildPatch, skip here. Check the
      // call-site name before any import binding rewrite so a local shadow wins.
      // Without an import binding, preserve the existing file-wide preference.
      // A member call counts only a member of that name here: a module-level
      // function of the name is not its target, so it does not keep the call
      // in this file.
      const hasSameFileDefinition = memberCall
        ? definesMember(srcFilePath, origDstName)
        : fileHasSymbol.get(srcFilePath)?.has(origDstName) === true;
      // Java: when every site of this call has a typed receiver and each one
      // resolved to a member in another file, a same-named method here is
      // some other class's. The call goes to a typed target (which its typed
      // relationship writes anyway), never to this file.
      if (hasSameFileDefinition && rel.predicate === 'CALLS' && typedCalls?.has(`${callerKey(rel)}\0${rel.dstName}`)) {
        const sites = typedSites(callerKey(rel), rel.dstName).map(site => typedCallTarget(srcFilePath, site));
        if (sites.length && sites.every(t => t && t.fp !== srcFilePath)) {
          resolved.push({ srcFilePath, srcName, dstFilePath: sites[0]!.fp, dstName: origDstName,
            dstQualifiedKey: sites[0]!.key, predicate: 'CALLS', confidence: 0.95, tier: 'type' });
          stats.resolvedType = (stats.resolvedType ?? 0) + 1;
          continue;
        }
      }
      if (
        hasSameFileDefinition &&
        (!binding || (rel.importBinding !== true && sameScopeDefines(result, srcName, origDstName)))
      ) {
        // The same-file edge buildPatchWithResolution writes for a plain call.
        // It still reads the call's memberCall flag, so it keys this one on a
        // member of the name and finds none when the file has only the
        // module-level function the property holds: tie the call to that
        // function here instead (confidence 0.8, as it is reached through a
        // property another file sets).
        if (propertyOptOut && !definesMember(srcFilePath, origDstName) &&
            (fileQKeys.get(srcFilePath)?.get(origDstName) ?? []).includes(origDstName)) {
          resolved.push({ srcFilePath, srcName, dstFilePath: srcFilePath, dstName: origDstName,
            dstQualifiedKey: origDstName, predicate: 'CALLS', confidence: 0.8 });
        }
        continue;
      }
      if (rel.importBinding === false) continue;

      // Lexical scope (JS/TS) — see JS_AMBIENT_CALLEES. An unbound bare call to
      // a test-runner / runtime global has no in-repo target beyond the files
      // the caller imports, whatever shares its name elsewhere; it stops after
      // the import tier below. The import tier still runs because CommonJS
      // destructuring (`const { test } = require('./helpers')`) records no
      // import binding. (`obj.describe()` is a member call, not the global.)
      const srcIsJsTs = srcLanguage === SupportedLanguages.JavaScript || srcLanguage === SupportedLanguages.TypeScript;
      const unboundAmbientCall = srcIsJsTs && rel.predicate === 'CALLS' && rel.bareCall === true &&
        !binding && JS_AMBIENT_CALLEES.has(origDstName);

      let bindingProviderFiles: string[] | undefined;
      if (rel.predicate === 'CALLS' || rel.predicate === 'EXTENDS' || rel.predicate === 'REFERENCES') {
        if (binding) {
          let providerFiles = bindingProviderFiles = [...new Set(resolveImportTargets(
            srcFilePath,
            srcLanguage,
            binding.pkg,
            binding.pkg,
            rel.predicate === 'CALLS' ? 'runtime' : 'types',
          ))];
          // Python `from . import x` with no submodule `x`: `x` is a name the
          // package itself defines, in its `__init__.py`.
          if (providerFiles.length === 0 && srcLanguage === SupportedLanguages.Python) {
            const packageInit = pythonRelativePackageInit(srcFilePath, binding);
            if (packageInit) providerFiles = bindingProviderFiles = [packageInit];
          }
          if (
            configuredBindingTargets !== undefined &&
            providerFiles.length === 1 &&
            fileHasSymbol.get(providerFiles[0])?.has(binding.imported)
          ) {
            const fp = providerFiles[0];
            const dstQualifiedKey = bestQKey(fileQKeys, fp, binding.imported);
            if (dstQualifiedKey !== null) {
              resolved.push({
                srcFilePath,
                srcName,
                dstFilePath: fp,
                dstName: origDstName,
                dstQualifiedKey,
                predicate: rel.predicate,
                confidence: 0.9,
                tier: 'binding',
              });
              continue;
            }
          }
          const publicMatches: Array<{ fp: string; local: string }> = [];
          for (const fp of providerFiles.length === 1 ? providerFiles : []) {
            // `imported` is the literal sentinel 'default' for a default import, never a
            // real export name, so a provider member that happens to be *called* `default`
            // (a method, getter, or static) must not satisfy the fallback.
            const local = filePublicNames.get(fp)?.get(binding.imported)
              ?? (binding.imported !== 'default' && fileHasSymbol.get(fp)?.has(binding.imported)
                ? binding.imported
                : undefined);
            if (local && fileHasSymbol.get(fp)?.has(local)) publicMatches.push({ fp, local });
          }
          if (publicMatches.length === 1) {
            const { fp, local } = publicMatches[0];
            const dstQualifiedKey = bestQKey(fileQKeys, fp, local);
            if (dstQualifiedKey !== null) {
              resolved.push({
                srcFilePath,
                srcName,
                dstFilePath: fp,
                dstName: origDstName,
                dstQualifiedKey,
                predicate: rel.predicate,
                confidence: 0.9,
                tier: 'binding',
              });
              continue;
            }
          }
          // `export { inner as outer } from './impl'`: the barrel names the
          // symbol without defining it, and the transitive tier below would
          // look for `outer` in impl. Follow the re-export to its source, one
          // hop, under the name it has there.
          const reexport = srcIsJsTs && providerFiles.length === 1
            ? summaries.get(providerFiles[0])?.exportPublicNames?.find(name => name[0] === binding.imported && name[2] !== undefined)
            : undefined;
          if (reexport) {
            const barrel = providerFiles[0];
            const reexportMatches: Array<{ fp: string; local: string }> = [];
            for (const fp of jsTsModuleSpecFiles(barrel, fileLanguage.get(barrel) ?? srcLanguage, reexport[2]!)) {
              const local = reexport[1] === 'default' ? filePublicNames.get(fp)?.get('default') : reexport[1];
              if (local && (fileQKeys.get(fp)?.get(local) ?? []).includes(local)) reexportMatches.push({ fp, local });
            }
            if (reexportMatches.length === 1) {
              const { fp, local } = reexportMatches[0];
              resolved.push({ srcFilePath, srcName, dstFilePath: fp, dstName: origDstName, dstQualifiedKey: local, predicate: rel.predicate, confidence: 0.8, tier: 'transitive' });
              continue;
            }
          }
        }
      }

      // Reachability filter for every cross-file tier below:
      //   - A bare call (`foo()`, rel.bareCall; set by the parser for JS/TS,
      //     Python, Rust and PHP) is resolved by lexical scope, so
      //     it can only denote a module-scope declaration. A class member of the
      //     same name (`SampleCommand.describe`) is reachable only through a
      //     receiver and is never a candidate.
      //   - A name bound by an explicit import of a bare package specifier that
      //     resolves to no in-repo file (`import { describe } from 'vitest'`)
      //     comes from THAT package. Only a file plausibly inside it may match:
      //     one in the co-ingested repo that publishes it (packageOf), else one
      //     under a directory named after it (`packages/utils/**` for
      //     `@acme/utils`, `packages/babel-types/**` for `@babel/types`). This
      //     keeps monorepo workspace imports resolving while an external
      //     package's names stop landing on unrelated same-named symbols (JS/TS only).
      // The global tier applies the first rule differently -- see there.
      const bareCall = rel.predicate === 'CALLS' && rel.bareCall === true;
      const boundPackage = srcIsJsTs && binding && isBarePackageSpecifier(binding.pkg) &&
        (bindingProviderFiles?.length ?? 0) === 0 && !(configuredBindingTargets?.length)
        ? binding.pkg
        : undefined;
      const boundPackageRepo = boundPackage !== undefined ? packageOf?.(boundPackage) : undefined;
      const definesAtModuleScope = (fp: string): boolean =>
        (fileQKeys.get(fp)?.get(dstName) ?? []).includes(dstName);
      const insideBoundPackage = (fp: string): boolean => {
        if (boundPackage === undefined) return true;
        if (boundPackageRepo !== undefined && repoOf) return repoOf(fp) === boundPackageRepo;
        return fileIsInsidePackage(fp, boundPackage, opts?.packageDirOf);
      };
      // A member call (rel.memberCall) is the mirror image: only a file that
      // defines a member of that name is a candidate, never one that only has
      // a module-scope function of it (#1020).
      const reachable = (fp: string): boolean =>
        (!bareCall || definesAtModuleScope(fp)) && (!memberCall || definesMember(fp, dstName)) && insideBoundPackage(fp);
      // A bare call's target is the module-scope key, even when the file also
      // has a same-named member that would make bestQKey ambiguous; a member
      // call's is the one member key.
      // PHP `handle()` and `$obj->handle()` are two relationships of one name
      // that may now resolve to different targets (a function, a method), so
      // the patch builder looks each up by its call kind.
      const callKind = rel.phpCallKind ? { phpCallKind: rel.phpCallKind } : {};
      const targetQKey = (fp: string): string | null => bareCall
        ? dstName
        : memberCall ? soleMemberQKey(fp, dstName) : bestQKey(fileQKeys, fp, dstName);

      // Tier 1b: qualifier-assisted (confidence 0.9 / 0.7)
      // For dotted names like "NodeKind.Decision" (emitted by field_expression queries):
      // find the file defining the qualifier, then check it also defines the member.
      // This breaks ties where both NodeKind.Decision and SourceType.Decision exist.
      const qualDot = dstName.lastIndexOf('.');
      if (qualDot !== -1) {
        const qualifierPart = dstName.slice(0, qualDot);
        const memberPart = dstName.slice(qualDot + 1);
        if (memberPart && qualifierPart) {
          // PHP `$this->m()` / `$typed->m()` on a class that inherits `m`.
          const phpInherited = srcLanguage === SupportedLanguages.PHP && rel.predicate === 'CALLS'
            ? phpInheritedMember(srcFilePath, qualifierPart, memberPart)
            : undefined;
          if (phpInherited) {
            resolved.push({
              srcFilePath, srcName, dstFilePath: phpInherited.fp, dstName: origDstName, dstQualifiedKey: phpInherited.key,
              predicate: rel.predicate, confidence: 0.9, tier: 'qualifier',
              ...(rel.phpCallKind ? { phpCallKind: rel.phpCallKind } : {}),
            });
            stats.resolvedQualifier++;
            continue;
          }
          // Rust `stats::report()`: `stats` is a module, bound by `mod stats;` or
          // `use crate::stats;`, or the call spells the path itself
          // (`crate::stats::report()`). A path into another crate, or one that
          // names no module file here, falls through to the tiers below.
          if (srcLanguage === SupportedLanguages.Rust && rel.predicate === 'CALLS') {
            const [head, ...rest] = qualifierPart.split('.');
            const aliases = result.importAliases;
            const headPath = aliases && Object.hasOwn(aliases, head) ? aliases[head]
              : rest.length > 0 && (head === 'crate' || head === 'self' || head === 'super') ? head
              : undefined;
            const target = headPath !== undefined
              ? rustPathCallTarget(srcFilePath, [headPath, ...rest].join('::'), memberPart)
              : undefined;
            if (target) {
              resolved.push({ srcFilePath, srcName, dstFilePath: target.fp, dstName: origDstName, dstQualifiedKey: target.key, predicate: rel.predicate, confidence: 0.9, tier: 'qualifier' });
              continue;
            }
          }
          const elixirAliasedModule = srcLanguage === SupportedLanguages.Elixir ? result.importAliases?.[qualifierPart]: undefined;
          // Python `import a.b as m`: `m.f` is `f` in the one file a.b names.
          // An ambiguous module stays unresolved here, as without the alias.
          const pythonAliasedModule = srcLanguage === SupportedLanguages.Python ? result.importAliases?.[qualifierPart] : undefined;
          const pythonAliasedFiles = pythonAliasedModule ? resolveImportQualifierTargets(srcFilePath, srcLanguage, pythonAliasedModule, true) : [];
          const aliasedImportMatches = srcLanguage === SupportedLanguages.Go ? resolveImportQualifierTargets(srcFilePath, srcLanguage, result.importAliases?.[qualifierPart] ?? '')
          : elixirAliasedModule ? (symbolToFiles.get(elixirAliasedModule) ?? []).filter(fp => fp !== srcFilePath)
          : pythonAliasedFiles.length === 1 ? pythonAliasedFiles
          : [];
          // The caller's own file defines `qualifier.member` (a `this.m()` /
          // `self.m()` call, which the parser rewrites to `Class.m`): the call
          // stays in this file, whatever same-named class defines it elsewhere.
          // A qualifier that is an import alias names another module instead.
          if (aliasedImportMatches.length === 0 && fileDefinesQualifiedMember(srcFilePath, qualifierPart, memberPart)) continue;
          // Try import-scoped qualifier first
          const qualifierSearchPool = aliasedImportMatches.length > 0
            ? aliasedImportMatches
            : [...importedFilePaths];
          const qualImportMatches: string[] = [];
          for (const fp of qualifierSearchPool) {
            if (phpHidesName(fp, qualifierPart)) continue;
            if (fileDefinesQualifiedMember(fp, qualifierPart, memberPart) || fileHasSymbol.get(fp)?.has(qualifierPart)) {
              qualImportMatches.push(fp);
            }
          }
          if (qualImportMatches.length === 0 && aliasedImportMatches.length > 0) {
            for (const fp of aliasedImportMatches) {
              if (fileHasSymbol.get(fp)?.has(memberPart)) qualImportMatches.push(fp);
            }
          }
          if (qualImportMatches.length === 1) {
            const qfp = qualImportMatches[0];
            const preferredQKey = elixirAliasedModule ? `${elixirAliasedModule}.${memberPart}` : aliasedImportMatches.length > 0 ? undefined : `${qualifierPart}.${memberPart}`;
            if (fileHasSymbol.get(qfp)?.has(memberPart)) {
              const dstQualifiedKey = bestQKey(fileQKeys, qfp, memberPart, preferredQKey);
              if (dstQualifiedKey !== null) {
                // dstName must match rel.dstName so buildPatchWithResolution can look it up
                resolved.push({ srcFilePath, srcName, dstFilePath: qfp, dstName: origDstName, dstQualifiedKey, predicate: rel.predicate, confidence: 0.9, tier: 'qualifier' });
              }
            }
            continue;
          }
          // Python module-qualified base (`class X(base.Base)`): a module-scope
          // class of the module the qualifier is imported as. No such import, no
          // edge from here: `nn.Module` from an external package stays unresolved.
          if (qualImportMatches.length === 0 && rel.predicate === 'EXTENDS' && srcLanguage === SupportedLanguages.Python) {
            const moduleMatches = pythonQualifierModuleFiles(srcFilePath, result, qualifierPart)
              .filter(fp => fp !== srcFilePath && (fileQKeys.get(fp)?.get(memberPart) ?? []).includes(memberPart));
            if (moduleMatches.length === 1) {
              resolved.push({ srcFilePath, srcName, dstFilePath: moduleMatches[0], dstName: origDstName, dstQualifiedKey: memberPart, predicate: rel.predicate, confidence: 0.9, tier: 'qualifier' });
              continue;
            }
          }
          // JS/TS module-qualified base (`class A extends ns.Base`,
          // `implements ns.I`): a module-scope type of the module `ns` is bound
          // to. A qualifier bound to a module stops here either way, so an
          // external `React.Component` never falls through to a same-named type.
          if (qualImportMatches.length === 0 && rel.predicate === 'EXTENDS' && srcIsJsTs) {
            const moduleFiles = jsTsQualifierModuleFiles(srcFilePath, srcLanguage, qualifierPart);
            if (moduleFiles !== undefined) {
              const definesMember = (fp: string): boolean =>
                fp !== srcFilePath && (fileQKeys.get(fp)?.get(memberPart) ?? []).includes(memberPart);
              const moduleMatches = moduleFiles.filter(definesMember);
              // Not defined in the module itself: a barrel re-exporting it.
              const reexportMatches = moduleMatches.length === 0
                ? jsTsReexportedFiles(moduleFiles).filter(definesMember)
                : [];
              if (moduleMatches.length === 1) {
                resolved.push({ srcFilePath, srcName, dstFilePath: moduleMatches[0], dstName: origDstName, dstQualifiedKey: memberPart, predicate: rel.predicate, confidence: 0.9, tier: 'qualifier' });
              } else if (reexportMatches.length === 1) {
                resolved.push({ srcFilePath, srcName, dstFilePath: reexportMatches[0], dstName: origDstName, dstQualifiedKey: memberPart, predicate: rel.predicate, confidence: 0.8, tier: 'qualifier' });
              }
              continue;
            }
          }
          // Global qualifier fallback — check files that define the qualified member.
          // Commodity gate (mirrors the bare-name global fallback below): a member
          // call like `client.map()` / `cache.get()` resolves on the member name
          // across module/repo boundaries; for builtin/stdlib member names that is a
          // false positive, so skip the global fallback (the import-scoped qualifier
          // tier above already had its chance). Favor under-connection.
          if (COMMODITY_CALLEE_NAMES.has(memberPart) || rel.superCall) {
            stats.skippedAmbiguous++;
            continue;
          }
          // Every file that defines `qualifier.member` -- the whole index, not
          // just this batch (a lookup, where it was a scan per call).
          const qualGlobalMatches = (qualifiedToFiles.get(`${qualifierPart}.${memberPart}`) ?? [])
            .filter(fp => fp !== srcFilePath
              && importLanguageCompatible(srcLanguage, fileLanguage.get(fp) ?? languageFromPath(fp)));
          if (qualGlobalMatches.length === 1) {
            const qfp = qualGlobalMatches[0];
            if (fileHasSymbol.get(qfp)?.has(memberPart)) {
              const dstQualifiedKey = bestQKey(fileQKeys, qfp, memberPart, `${qualifierPart}.${memberPart}`);
              if (dstQualifiedKey !== null) {
                resolved.push({ srcFilePath, srcName, dstFilePath: qfp, dstName: origDstName, dstQualifiedKey, predicate: rel.predicate, confidence: 0.7, tier: 'qualifier' });
              }
            }
          }
          continue; // qualified name exhausted — don't try bare-name tiers
        }
      }

      // Tier 2: import-scoped (confidence 0.9)
      const importMatches = definersIn(importedFilePaths, importedOrder, dstName)
        .filter(fp => reachable(fp) && !phpHidesName(fp, dstName));
      const narrowedImportMatches = narrowByRepoDeps(narrowCCandidates(importMatches, srcFilePath, srcLanguage, srcName, dstName), srcFilePath);

      if (narrowedImportMatches.length === 1) {
        const fp = narrowedImportMatches[0];
        const dstQualifiedKey = targetQKey(fp);
        if (dstQualifiedKey === null) continue; // ambiguous — do not emit bad nodeId
        resolved.push({ srcFilePath, srcName, dstFilePath: fp, dstName: origDstName, dstQualifiedKey, predicate: rel.predicate, confidence: 0.9, tier: 'import', ...callKind });
        continue;
      }
      if (unboundAmbientCall) continue;
      // Commodity gate: beyond the precise import-scoped tier above, the remaining
      // tiers (transitive re-export hops at 0.8, global symbol fallback at 0.5)
      // resolve a bare call on name alone and can cross module/package/repo
      // boundaries. For builtin/stdlib member names (`.get()`, `.map()`, `.then()`)
      // a single narrowed match is a false positive (observed: core-ingestion's
      // `.map()`/`.get()` linking to an unrelated client's `map`/`get`). Symbols
      // defined in many files are project-level commodities with the same problem.
      // Favor under-connection: stop here rather than emit a bogus cross-boundary
      // edge. The explicit import-scoped tier above is unaffected.
      if (COMMODITY_CALLEE_NAMES.has(dstName) || (symbolToFiles.get(dstName)?.length ?? 0) >= COMMODITY_DEF_FILE_THRESHOLD) {
        stats.skippedAmbiguous++;
        continue;
      }
      // Tier 2.5: transitive import-scoped (confidence 0.8) — one re-export hop away
      const transitiveMatches = definersIn(transitiveFilePaths, transitiveOrder, dstName).filter(reachable);
      const narrowedTransitiveMatches = narrowByRepoDeps(narrowCCandidates(transitiveMatches, srcFilePath, srcLanguage, srcName, dstName), srcFilePath);

      if (narrowedTransitiveMatches.length === 1) {
        const fp = narrowedTransitiveMatches[0];
        const dstQualifiedKey = targetQKey(fp);
        if (dstQualifiedKey === null) continue;
        resolved.push({ srcFilePath, srcName, dstFilePath: fp, dstName: origDstName, dstQualifiedKey, predicate: rel.predicate, confidence: 0.8, tier: 'transitive', ...callKind });
        continue;
      }
      if (configuredBindingTargets?.length === 0) continue;
      if (rel.predicate === 'CALLS' && relativeCallBindings.get(srcFilePath)?.has(origDstName)) {
        stats.skippedAmbiguous++;
        continue;
      }
      // Tier 3: global fallback (confidence 0.5) — uses inverted symbol index
      // instead of scanning all files.
      // Skip for C/C++ REFERENCES: struct/type references that don't resolve via the
      // import chain come from system headers (e.g. <net/if.h>) and must not be
      // linked to an in-repo definition of the same name.
      if (rel.predicate === 'REFERENCES' &&
          (srcLanguage === SupportedLanguages.C || srcLanguage === SupportedLanguages.CPlusPlus)) {
        continue;
      }
      stats.globalFallbacks++;
      const candidates = symbolToFiles.get(dstName) ?? [];
      // A bare call never lands on a class member, but here -- unlike the import
      // tiers -- members still count toward ambiguity. Nothing ties an unbound
      // name to this tier's candidates: in an ES module it is usually a local,
      // a parameter or a closure variable (`const gte = ...; gte(x)`). Filtering
      // the members out first would turn an ambiguous name into a "unique" one
      // and link that local to an unrelated module's function of the same name.
      // TypeScript: a heritage base that no import binds and no imported file
      // defines (`implements Iterable<T>`, `extends PromiseLike<T>`) is a
      // global -- lib.d.ts, an @types package, or an in-repo ambient
      // declaration. A module's types are not globals, so a candidate the
      // index knows is a TS module (tsModule) only counts for a type it puts in
      // `declare global {}`, never for a same-named module type. Any other
      // candidate -- a declaration file, a script and its namespaces, or a
      // summary written before tsModule existed -- keeps the plain fallback,
      // as does a name `import X = require('./x')` or
      // `const { X } = require('./x')` binds: the resolver does not follow
      // CommonJS exports.
      const srcAliases = summaries.get(srcFilePath)?.importAliases;
      const tsUnboundBase = srcLanguage === SupportedLanguages.TypeScript && rel.predicate === 'EXTENDS' && !binding &&
        !(srcAliases && (Object.hasOwn(srcAliases, dstName) || Object.hasOwn(srcAliases, TS_REQUIRE_BINDING_KEY(dstName))));
      const tsGlobalCandidate = (fp: string): boolean => {
        const summary = summaries.get(fp);
        return !summary?.tsModule || (summary.tsGlobalTypes ?? []).includes(dstName);
      };
      let globalMatches = candidates.filter(fp =>
        fp !== srcFilePath && fileLanguage.get(fp) === srcLanguage && insideBoundPackage(fp) &&
        (!tsUnboundBase || tsGlobalCandidate(fp)));
      const importHint = pickCallerAlignedCandidate(importMatches, srcName, dstName)?.chosen
        ?? pickCallerAlignedCandidate(transitiveMatches, srcName, dstName)?.chosen;
      if (importHint) {
        const hintedStem = candidateStem(importHint);
        const stemMatches = globalMatches.filter(fp => candidateStem(fp) === hintedStem);
        if (stemMatches.length > 0) globalMatches = stemMatches;
      }
      stats.globalCandidateTotal += globalMatches.length;

      const resolvedMatches = narrowByRepoDeps(narrowCCandidates(globalMatches, srcFilePath, srcLanguage, srcName, dstName), srcFilePath);

      if (resolvedMatches.length === 1) {
        const fp = resolvedMatches[0];
        // A bare call never lands on a member: skip a file whose only
        // definition of the name is one.
        if (bareCall && !definesAtModuleScope(fp)) continue;
        // A member call lands only on a member: skip a file that has no member
        // of the name (only a module-level function of it).
        if (memberCall && !definesMember(fp, dstName)) continue;
        const dstQualifiedKey = targetQKey(fp);
        if (dstQualifiedKey === null) continue; // ambiguous — do not emit bad nodeId
        resolved.push({ srcFilePath, srcName, dstFilePath: fp, dstName: origDstName, dstQualifiedKey, predicate: rel.predicate, confidence: 0.5, tier: 'global', ...callKind });
        stats.resolvedGlobal++;
        continue;
      }
      if (narrowedImportMatches.length > 1 || narrowedTransitiveMatches.length > 1 || resolvedMatches.length > 1) {
        stats.skippedAmbiguous++;
      }
      // 0 or >1 matches after all tiers — leave as dangling edge, do not emit
    }
    pickOverloads();
  }

  // Cross-repo dependency gate (co-ingest): keep a cross-repo edge only when the
  // source repo imports the target repo's package. Intra-repo and single-repo
  // edges are untouched. A repo with no detected dependency to the target is
  // treated as unrelated — its same-named-symbol matches are dropped.
  if (repoOf && repoDeps) {
    return resolved.filter(e => {
      const sr = repoOf(e.srcFilePath);
      const dr = repoOf(e.dstFilePath);
      if (sr === undefined || dr === undefined || sr === dr) return true;
      return repoDeps!.get(sr)?.has(dr) === true;
    });
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Whether a definition the parser keeps without a container is still a member,
 * reached only through a receiver (FileParseResult.bareMembers): any method
 * (a JS/TS object-literal method), a JS/TS `obj.m = function () {}`
 * assignment other than to `exports`, and a Rust function inside an `impl` or
 * `trait` block.
 */
function isBareMemberDefinition(defNode: any, kind: NodeKind): boolean {
  if (kind === 'method') return true;
  if (defNode.type === 'expression_statement') {
    const left = defNode.namedChild(0)?.type === 'assignment_expression'
      ? defNode.namedChild(0).childForFieldName('left') : undefined;
    if (left?.type !== 'member_expression') return false;
    // `exports.f = function` is the module's own function, not a member.
    const object = left.childForFieldName('object')?.text;
    return object !== 'exports' && object !== 'module.exports';
  }
  if (defNode.type === 'function_item') {
    const owner = defNode.parent?.type === 'declaration_list' ? defNode.parent.parent?.type : undefined;
    return owner === 'impl_item' || owner === 'trait_item';
  }
  return false;
}

function findEnclosing(
  ranges: Array<{ name: string; start: number; end: number }>,
  line: number,
  excludeName: string
): string | null {
  // Find the innermost class/interface that contains this line
  let best: { name: string; start: number; end: number } | null = null;
  for (const r of ranges) {
    if (r.name === excludeName) continue;
    if (line >= r.start && line <= r.end) {
      if (!best || (r.end - r.start) < (best.end - best.start)) {
        best = r;
      }
    }
  }
  return best?.name ?? null;
}

/**
 * The innermost definition whose body contains `line` — what a call or a
 * reference on that line should be attributed to.
 *
 * `constant` counts. A constant's initializer is a body like any other: the
 * `z.object(...)` in `const schema = z.object({...})` is a call made by
 * `schema`, and a Scala `var baz: NodeKind = NodeKind.File` is the holder of
 * the reference to `NodeKind`, not its enclosing class (#557). Those constants
 * arrived here as `kind: 'function'` until Ix#679 gave them their own kind, so
 * leaving them out would have quietly re-coarsened every such edge to the class
 * or the file.
 */
function findEnclosingDefinition(
  entities: ParsedEntity[],
  line: number
): string | null {
  const best = enclosingDefinitionEntity(entities, line);
  return best ? qualifiedKey(best) : null;
}

/** `findEnclosingDefinition`, returning the entity itself. */
function enclosingDefinitionEntity(
  entities: ParsedEntity[],
  line: number
): ParsedEntity | null {
  let best: ParsedEntity | null = null;
  for (const e of entities) {
    if (e.kind !== 'function' && e.kind !== 'method' && e.kind !== 'constant') continue;
    if (line >= e.lineStart && line <= e.lineEnd) {
      if (!best || (e.lineEnd - e.lineStart) < (best.lineEnd - best.lineStart)) {
        best = e;
      }
    }
  }
  return best;
}

/**
 * The erased parameter-type signature of a Java method or constructor
 * declaration, as it appears in an overload's identity key: `String,int`,
 * `Map,T...`, `` for no parameters. Each type is written as in the source with
 * generics, annotations and whitespace removed; an array keeps its `[]`
 * wherever it was written (`int c[]` is `int[]`), varargs are `T...`, and an
 * explicit receiver (`A this`) is not a parameter. Null when the declaration
 * has no parameter list to read.
 */
function javaErasedSignature(defNode: any): string | null {
  const parameters = defNode.childForFieldName?.('parameters');
  if (!parameters) return null;
  const types: string[] = [];
  for (const parameter of parameters.namedChildren as any[]) {
    if (parameter.type === 'formal_parameter') {
      const type = parameter.childForFieldName('type');
      if (!type) return null;
      types.push(eraseJavaType(type.text + (parameter.childForFieldName('dimensions')?.text ?? '')));
    } else if (parameter.type === 'spread_parameter') {
      // No field names here: [modifiers] type `...` variable_declarator.
      const type = (parameter.namedChildren as any[])
        .find(child => child.type !== 'modifiers' && child.type !== 'variable_declarator');
      if (!type) return null;
      types.push(`${eraseJavaType(type.text)}...`);
    }
    // receiver_parameter, comments: not part of the signature.
  }
  return types.join(',');
}

/** A Java type as written, without type arguments, annotations, comments or whitespace. */
function eraseJavaType(text: string): string {
  const bare = text
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
    .replace(/@[\w$.]+(\s*\((?:[^()]|\([^()]*\))*\))?/g, '');
  let erased = '';
  let depth = 0;
  for (const ch of bare) {
    if (ch === '<') depth++;
    else if (ch === '>') depth = Math.max(0, depth - 1);
    else if (depth === 0 && !/\s/.test(ch)) erased += ch;
  }
  return erased;
}
