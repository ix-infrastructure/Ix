# Copyright 2026 Ix Infrastructure Inc.

class Ix < Formula
  desc "Persistent memory for LLM systems — CLI for the Ix knowledge graph"
  homepage "https://github.com/ix-infrastructure/Ix"
  url "https://github.com/ix-infrastructure/Ix/archive/refs/tags/v0.14.0.tar.gz"
  sha256 "d15c309995215746f6714253a9506accea27bc5e853d67ac41d44211a89ede09"
  license "Apache-2.0"
  head "https://github.com/ix-infrastructure/Ix.git", branch: "main"

  depends_on "node@22"

  def install
    # core-ingestion must be built first — the CLI build depends on it
    cd "core-ingestion" do
      system "npm", "install", "--silent"
      system "npm", "run", "build"
    end

    cd "ix-cli" do
      system "npm", "install", "--silent"
      # Sync package.json version with the formula version
      system "npm", "version", version.to_s, "--no-git-tag-version", "--allow-same-version"
      # Run tsc directly — npm run build would redundantly rebuild core-ingestion
      # via build-core-ingestion.mjs, which triggers native module compilation
      system "npx", "tsc"
      # The backend compose file `ix docker start` writes to ~/.ix/backend/.
      # npm run build copies it into dist/; this build skips npm run build.
      cp "../docker-compose.standalone.yml", "dist/docker-compose.standalone.yml"

      # Install the compiled CLI and its dependencies
      libexec.install "dist", "node_modules", "package.json"

      # Runtime modules imported by the compiled CLI are a single relocatable
      # directory in releases that ship it. Until the next release, the stable
      # v0.14.0 source archive still has the banner renderer under scripts/.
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

    # The harness skill is a runtime asset consumed by `ix install`.
    (libexec/"skills").mkpath
    cp_r "skills/ix", libexec/"skills"

    # Install core-ingestion runtime (parser + tree-sitter grammars)
    # The CLI loads these at runtime via a relative path from dist/cli/commands/
    #
    # Only now that ix-cli has compiled: `install` moves the files, and ix-cli's
    # tsc reads core-ingestion's declarations from ../core-ingestion/dist (the
    # `paths` entries in ix-cli/tsconfig.json, #953). Moved any earlier, they
    # are gone when tsc looks for them and the build fails with TS2307.
    (prefix/"core-ingestion").install Dir["core-ingestion/dist", "core-ingestion/node_modules", "core-ingestion/package.json"]
  end

  def caveats
    <<~EOS
      The ix CLI is installed. To start the backend:

        ix docker start

      This requires Docker Desktop to be running.
      The backend runs as two containers: ArangoDB + Memory Layer.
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
    else
      # The current stable source archive (v0.14.0) predates the runtime move.
      assert_path_exists libexec/"scripts/render-logo.mjs"
    end
    banner_check = <<~JS
      const { pathToFileURL } = await import("node:url");
      const { renderBanner } = await import(pathToFileURL(process.argv[1]).href);
      if (!renderBanner()) throw new Error("packaged banner renderer did not load");
    JS
    system Formula["node@22"].opt_bin/"node", "--input-type=module", "-e", banner_check, (libexec/"dist/cli/banner.js").to_s
    if (libexec/"runtime/install-skill.mjs").exist?
      install_report = shell_output("#{bin}/ix install --dry-run --json")
      assert_match '"dryRun": true', install_report
      assert_match '"hosts": [', install_report
    end
  end
end
