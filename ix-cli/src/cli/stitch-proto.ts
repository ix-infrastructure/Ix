// Copyright 2026 Ix Infrastructure Inc.

/**
 * Cross-repository identity of protobuf services.
 *
 * Repositories that talk over gRPC each carry the service's `.proto`: the
 * server's repository defines it, clients keep a copy next to their generated
 * stubs. Grep cannot connect the copies before a change lands (a new RPC
 * exists in one of them only), and a package's npm name never does. The
 * service's fully qualified name -- `package.Service`, what gRPC itself routes
 * on -- does.
 *
 * Each service a repository's `.proto` files declare is registered with the
 * stitcher under `proto:<package>.<Service>` as both provided and consumed:
 * every copy is a peer, and the backend's join (same name, different
 * workspace) links each repository's declaration to every other's.
 *
 * Two checkouts of the SAME repository (worktrees, clones) are different
 * workspaces too, and each declares the same services. The stitch request
 * carries the repository's identity (`repositoryKey`, root commits) so a
 * backend that reads it skips those pairs; an older backend links them, which
 * `ix impact` drops when it lists other repositories.
 */

export const PROTO_STITCH_PREFIX = "proto:";

/**
 * Packages whose services every gRPC user vendors (health checks, reflection,
 * Google APIs). Linking through them would join unrelated repositories into
 * one system.
 */
const SHARED_PACKAGE = /^(?:google|grpc|envoy|opentelemetry|io\.grpc)(?:\.|$)/;

export interface ProtoParsedFile {
  filePath: string;
  entities?: Array<{ name: string; kind: string; container?: string }>;
}

export interface ProtoService {
  /** The stitch name: `proto:<package>.<Service>`. */
  name: string;
  filePath: string;
  /** The service's qualified key in its file (its node id is derived from it). */
  qk: string;
}

/** The services a parsed `.proto` file declares, keyed by fully qualified name. None without a package. */
export function protoServices(file: ProtoParsedFile): ProtoService[] {
  if (!file.filePath.endsWith(".proto")) return [];
  const entities = file.entities ?? [];
  const pkg = entities.find((e) => e.kind === "module")?.name;
  if (!pkg || SHARED_PACKAGE.test(pkg)) return [];
  return entities
    .filter((e) => e.kind === "interface" && !e.container)
    .map((e) => ({ name: `${PROTO_STITCH_PREFIX}${pkg}.${e.name}`, filePath: file.filePath, qk: e.name }));
}
