# Copyright 2026 Ix Infrastructure Inc.

class Ix < Formula
  desc "Persistent memory for LLM systems — CLI for the Ix knowledge graph"
  homepage "https://github.com/ix-infrastructure/Ix"
  url "https://github.com/ix-infrastructure/Ix/archive/refs/tags/v0.15.0.tar.gz"
  sha256 "d8504bae4bd522f44f1f10cf72b191168a1bd45ccb13ecbcc1373810687fe433"
  license "Apache-2.0"
  head "https://github.com/ix-infrastructure/Ix.git", branch: "main"

  depends_on "node@22"

  def install
    # Build what the release job (.github/workflows/release.yml) builds: npm ci
    # from the lockfiles, `npm run build`, then dev dependencies pruned. Any
    # other recipe ships a different artefact from the release archives (#977).
    cd "core-ingestion" do
      # Installs and compiles the native tree-sitter bindings. ix-cli's
      # `npm run build` below then builds core-ingestion's dist/; its
      # build-core-ingestion.mjs skips its own `npm ci` because node_modules
      # already exists, so nothing is compiled twice.
      system "npm", "ci", "--silent"
    end

    cd "ix-cli" do
      system "npm", "ci", "--silent"
      # Builds core-ingestion, compiles with tsconfig.build.json (the test files
      # stay out of dist/) and copies the backend compose file that
      # `ix docker start` writes out into dist/.
      system "npm", "run", "build"
      # Sync package.json version with the formula version
      system "npm", "version", version.to_s, "--no-git-tag-version", "--allow-same-version"
      # The build has used the toolchain; ship the runtime dependencies only.
      system "npm", "prune", "--omit=dev"

      # Install the compiled CLI and its dependencies
      libexec.install "dist", "node_modules", "package.json"

      # Runtime modules imported by the compiled CLI are a single relocatable
      # directory in releases that ship it. Archives from v0.15.0 and earlier
      # lack runtime/, so they still have the banner renderer under scripts/.
      (libexec/"assets").install "assets/logo.png"
      runtime_files = Dir["runtime/*"]
      if runtime_files.empty?
        (libexec/"scripts").install "scripts/render-logo.mjs", "scripts/render-logo.d.mts"
      else
        (libexec/"runtime").install runtime_files
      end

      # Create a wrapper script that invokes node with the correct path
      (bin/"ix").write <<~EOS
        #!/bin/bash
        exec "#{Formula["node@22"].opt_bin}/node" "#{libexec}/dist/cli/main.js" "$@"
      EOS
    end

    # Only now that ix-cli has built. `install` moves files, and ix-cli's
    # `npm run build` builds core-ingestion in place from its node_modules, then
    # its tsc reads core-ingestion's declarations from ../core-ingestion/dist
    # (the `paths` entries in ix-cli/tsconfig.json, #953). Moving or pruning
    # core-ingestion any earlier breaks that build (TS2307 when it was moved).
    cd "core-ingestion" do
      system "npm", "prune", "--omit=dev"
      # tree-sitter-cli arrives transitively as a runtime dependency but is
      # grammar-authoring tooling that nothing runs at run time. The release
      # job deletes it too.
      rm_r Dir["node_modules/tree-sitter-cli", "node_modules/.bin/tree-sitter"]
    end

    # The harness skill is a runtime asset consumed by `ix install`.
    (libexec/"skills").mkpath
    cp_r "skills/ix", libexec/"skills"

    # Install core-ingestion runtime (parser + tree-sitter grammars)
    # The CLI loads these at runtime via a relative path from dist/cli/commands/
    (prefix/"core-ingestion").install Dir["core-ingestion/dist", "core-ingestion/node_modules", "core-ingestion/package.json"]
  end

  def caveats
    <<~EOS
      The ix CLI is installed. To start the backend:

        ix docker start

      This requires Docker Desktop to be running.
      The backend runs as two containers: ArangoDB + Memory Layer.

      The graph visualizer used by `ix view` (System Compass) is not part of
      this formula. Fetch it into ~/.ix/cli/compass with:

        ix upgrade

      That also updates the backend. The CLI itself stays with `brew upgrade ix`.
    EOS
  end

  test do
    # `ix --help` renders a custom help screen (buildHelpText) that has never
    # contained the word "Usage:", so the previous assertion could only fail.
    # --version is both stable and meaningful: the install step above syncs
    # package.json to the formula version, so this proves the built CLI runs
    # *and* that it is the version brew thinks it installed.
    assert_match version.to_s, shell_output("#{bin}/ix --version")
    assert_path_exists libexec/"skills/ix/SKILL.md"
    if (libexec/"runtime/install-skill.mjs").exist?
      assert_path_exists libexec/"runtime/render-logo.mjs"
      assert_path_exists libexec/"runtime/skill-harnesses.mjs"
      assert_path_exists libexec/"runtime/archive-safety.mjs"
    else
      # Archives from v0.15.0 and earlier lack runtime/.
      assert_path_exists libexec/"scripts/render-logo.mjs"
    end

    banner_check = <<~JS
      const { pathToFileURL } = await import("node:url");
      const { renderBanner } = await import(pathToFileURL(process.argv[1]).href);
      if (!renderBanner()) throw new Error("packaged banner renderer did not load");
    JS
    system Formula["node@22"].opt_bin/"node", "--input-type=module", "-e", banner_check, (libexec/"dist/cli/banner.js").to_s

    # --version never loads core-ingestion: the CLI reaches it through a dynamic
    # import on the first `ix map`. So parse something, as the release job does
    # after its prune, to prove the pruned grammars still load.
    (testpath/"parse.mjs").write <<~EOS
      const { parseFile } = await import("#{prefix}/core-ingestion/dist/index.js");
      await import("#{prefix}/core-ingestion/dist/patch-builder.js");
      if (!parseFile("smoke.ts", "export const smoke = 1;\\n")) throw new Error("core-ingestion parsed nothing");
      console.log("parsed");
    EOS
    assert_equal "parsed", shell_output("#{Formula["node@22"].opt_bin}/node #{testpath}/parse.mjs").strip

    # npm run build compiles with tsconfig.build.json, so no tests ship...
    assert_empty Dir["#{libexec}/dist/**/__tests__"]
    # ...and copies in the compose file `ix docker start` writes out.
    assert_path_exists libexec/"dist/docker-compose.standalone.yml"
    if (libexec/"runtime/install-skill.mjs").exist?
      install_report = shell_output("#{bin}/ix install --dry-run --json")
      assert_match '"dryRun": true', install_report
      assert_match '"hosts": [', install_report
    end
  end
end
