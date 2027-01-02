// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from 'vitest';

import { parseFile, summarizeParseResult } from '../index.js';

describe('PHP queries', () => {
  it('normalizes namespace imports to the imported class name', () => {
    const result = parseFile(
      '/repo/UseCase.php',
      `<?php
namespace App;

use Vendor\\Contracts\\DomainService;
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toContainEqual({
      srcName: 'UseCase.php',
      dstName: 'DomainService',
      predicate: 'IMPORTS',
      importRaw: 'Vendor\\Contracts\\DomainService',
    });
  });

  it('records PHP namespace scope for semicolon and braced declarations', () => {
    const result = parseFile(
      '/repo/Types.php',
      `<?php
namespace First\\Space;
class FirstType {}
namespace Second\\Space;
class SecondType {}
      `,
    );
    const braced = parseFile(
      '/repo/Braced.php',
      `<?php
namespace Vendor\\Package { class User {} }
namespace { class GlobalThing {} }
      `,
    );

    expect(result?.entities.find(entity => entity.name === 'FirstType')?.packageScope).toBe('First\\Space');
    expect(result?.entities.find(entity => entity.name === 'SecondType')?.packageScope).toBe('Second\\Space');
    expect(braced?.entities.find(entity => entity.name === 'User')?.packageScope).toBe('Vendor\\Package');
    expect(braced?.entities.find(entity => entity.name === 'GlobalThing')?.packageScope).toBe('');
  });

  it('distinguishes function and constant imports from class imports', () => {
    const result = parseFile(
      '/repo/Imports.php',
      `<?php
use Vendor\\Package\\User;
use function Vendor\\Package\\helper;
use const Vendor\\Package\\FLAG;
      `,
    );

    expect(result?.relationships.filter(rel => rel.predicate === 'IMPORTS')).toEqual([
      {
        srcName: 'Imports.php',
        dstName: 'User',
        predicate: 'IMPORTS',
        importRaw: 'Vendor\\Package\\User',
      },
      {
        srcName: 'Imports.php',
        dstName: 'helper',
        predicate: 'IMPORTS',
        importRaw: 'Vendor\\Package\\helper',
        importKind: 'function',
      },
      {
        srcName: 'Imports.php',
        dstName: 'FLAG',
        predicate: 'IMPORTS',
        importRaw: 'Vendor\\Package\\FLAG',
        importKind: 'const',
      },
    ]);
  });

  it('records the name an aliased use clause binds', () => {
    const result = parseFile(
      '/repo/Aliases.php',
      `<?php
use App\\Models\\Account as Acct;
use Vendor\\One\\Alpha, Vendor\\Two\\Beta as Bee;
use App\\Legacy\\{Account as OldAccount, Ledger};
      `,
    );

    const imports = result?.relationships.filter(rel => rel.predicate === 'IMPORTS')
      .map(({ dstName, importRaw, importAliased, importLocal }) => ({ dstName, importRaw, importAliased, importLocal }));
    expect(imports).toEqual([
      { dstName: 'Account', importRaw: 'App\\Models\\Account', importAliased: true, importLocal: 'Acct' },
      { dstName: 'Alpha', importRaw: 'Vendor\\One\\Alpha', importAliased: undefined, importLocal: undefined },
      { dstName: 'Beta', importRaw: 'Vendor\\Two\\Beta', importAliased: true, importLocal: 'Bee' },
      { dstName: 'Account', importRaw: 'App\\Legacy\\Account', importAliased: true, importLocal: 'OldAccount' },
      { dstName: 'Ledger', importRaw: 'App\\Legacy\\Ledger', importAliased: undefined, importLocal: undefined },
    ]);
  });

  it('distinguishes PHP constructors from function and member calls', () => {
    const result = parseFile(
      '/repo/Calls.php',
      `<?php
function run(Service $service): void {
    new Service();
    helper();
    $service->execute();
}
      `,
    );

    expect(result?.relationships.filter(rel => rel.predicate === 'CALLS')).toEqual([
      { srcName: 'run', dstName: 'Service', predicate: 'CALLS', phpCallKind: 'constructor' },
      { srcName: 'run', dstName: 'helper', predicate: 'CALLS', phpCallKind: 'function', bareCall: true },
      { srcName: 'run', dstName: 'Service.execute', predicate: 'CALLS', phpCallKind: 'member' },
    ]);
  });

  it('captures every member of a grouped namespace use', () => {
    const result = parseFile(
      '/repo/UseCase.php',
      `<?php
namespace App;

use Vendor\\Contracts\\{DomainService, Repo};
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toContainEqual({
      srcName: 'UseCase.php',
      dstName: 'DomainService',
      predicate: 'IMPORTS',
      importRaw: 'Vendor\\Contracts\\DomainService',
    });
    expect(result!.relationships).toContainEqual({
      srcName: 'UseCase.php',
      dstName: 'Repo',
      predicate: 'IMPORTS',
      importRaw: 'Vendor\\Contracts\\Repo',
    });
  });

  it('captures grouped use members with the shared prefix, never the alias', () => {
    const result = parseFile(
      '/repo/UseCase.php',
      `<?php
namespace App;

use Vendor\\Contracts\\{DomainService as DS, Repo};
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toContainEqual({
      srcName: 'UseCase.php',
      dstName: 'DomainService',
      predicate: 'IMPORTS',
      importRaw: 'Vendor\\Contracts\\DomainService',
      // #1021: the clause binds DS, so it is flagged like `use X as Y`.
      importAliased: true,
      importLocal: 'DS',
    });
    expect(result!.relationships).toContainEqual({
      srcName: 'UseCase.php',
      dstName: 'Repo',
      predicate: 'IMPORTS',
      importRaw: 'Vendor\\Contracts\\Repo',
    });
    // The `as DS` alias is a local name, never an imported symbol.
    expect(result!.relationships.filter((r) => r.predicate === 'IMPORTS' && r.dstName === 'DS')).toEqual([]);
  });

  it('captures grouped use members with sub-namespaces and aliases', () => {
    const result = parseFile(
      '/repo/UseCase.php',
      [
        '<?php',
        'namespace App\\Admin;',
        '',
        'use App\\{Models\\Base as Root, Models\\Other};',
      ].join('\n'),
    );

    expect(result).not.toBeNull();
    expect(result!.relationships.filter(r => r.predicate === 'IMPORTS')).toEqual([
      {
        srcName: 'UseCase.php',
        dstName: 'Base',
        predicate: 'IMPORTS',
        importRaw: 'App\\Models\\Base',
        importAliased: true,
        importLocal: 'Root',
      },
      {
        srcName: 'UseCase.php',
        dstName: 'Other',
        predicate: 'IMPORTS',
        importRaw: 'App\\Models\\Other',
      },
    ]);
  });

  it('records importKind on grouped use function and use const declarations', () => {
    const result = parseFile(
      '/repo/Imports.php',
      [
        '<?php',
        'namespace App\\Admin;',
        '',
        'use function App\\{other as Base, helper};',
        'use const App\\{FLAG as F};',
        'use App\\{function inlineFn, const INLINE_CONST, Models\\RealClass};',
      ].join('\n'),
    );

    expect(result).not.toBeNull();
    expect(result!.relationships.filter(r => r.predicate === 'IMPORTS')).toEqual([
      {
        srcName: 'Imports.php',
        dstName: 'other',
        predicate: 'IMPORTS',
        importRaw: 'App\\other',
        importKind: 'function',
        importAliased: true,
        importLocal: 'Base',
      },
      {
        srcName: 'Imports.php',
        dstName: 'helper',
        predicate: 'IMPORTS',
        importRaw: 'App\\helper',
        importKind: 'function',
      },
      {
        srcName: 'Imports.php',
        dstName: 'FLAG',
        predicate: 'IMPORTS',
        importRaw: 'App\\FLAG',
        importKind: 'const',
        importAliased: true,
        importLocal: 'F',
      },
      {
        srcName: 'Imports.php',
        dstName: 'inlineFn',
        predicate: 'IMPORTS',
        importRaw: 'App\\inlineFn',
        importKind: 'function',
      },
      {
        srcName: 'Imports.php',
        dstName: 'INLINE_CONST',
        predicate: 'IMPORTS',
        importRaw: 'App\\INLINE_CONST',
        importKind: 'const',
      },
      {
        srcName: 'Imports.php',
        dstName: 'RealClass',
        predicate: 'IMPORTS',
        importRaw: 'App\\Models\\RealClass',
      },
    ]);
  });

  it.each([
    ['braced',
      ['<?php', 'namespace App { use X\\Base; use Y\\{Other}; }', 'namespace { use Z\\GlobalOne; use W\\{GlobalTwo}; }'].join('\n'),
      ''],
    ['unbraced',
      ['<?php', 'namespace App;', 'use X\\Base; use Y\\{Other};', 'namespace OtherApp;', 'use Z\\GlobalOne; use W\\{GlobalTwo};'].join('\n'),
      'otherapp'],
  ])('records each PHP import namespace in a file with several %s blocks', (_, source, secondScope) => {
    const result = parseFile('/repo/Imports.php', source);
    expect(result).not.toBeNull();
    const expected = [
      ['Base', 'app'],
      ['Other', 'app'],
      ['GlobalOne', secondScope],
      ['GlobalTwo', secondScope],
    ];
    const scopes = (items: Array<{ dstName: string; importScope?: string }>) =>
      items.map(i => [i.dstName, i.importScope]);
    expect(scopes(result!.relationships.filter(r => r.predicate === 'IMPORTS'))).toEqual(expected);
    const stored = JSON.parse(JSON.stringify(summarizeParseResult(result!)));
    expect(scopes(stored.imports)).toEqual(expected);
  });

  it('resolves calls through typed properties and method parameters', () => {
    const result = parseFile(
      '/repo/UseCase.php',
      `<?php
interface DomainService
{
    public function create(): void;
}

interface Repository
{
    public function create(): void;
}

final class UseCase
{
    private AuditLogger $auditLogger;

    public function __construct(
        private DomainService $domainService,
        private Repository $repository,
    ) {}

    public function create(Logger $logger): void
    {
        $this->domainService->create();
        $this->repository?->create();
        $this->auditLogger->write();
        $logger->write();
        $this->finish();
    }

    private function finish(): void {}
}
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toEqual(
      expect.arrayContaining([
        { srcName: 'UseCase.create', dstName: 'DomainService.create', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'UseCase.create', dstName: 'Repository.create', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'UseCase.create', dstName: 'AuditLogger.write', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'UseCase.create', dstName: 'Logger.write', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'UseCase.create', dstName: 'UseCase.finish', predicate: 'CALLS', phpCallKind: 'member' },
      ]),
    );
    expect(result!.relationships).not.toContainEqual({
      srcName: 'UseCase.create',
      dstName: 'create',
      predicate: 'CALLS',
      phpCallKind: 'member',
    });
    expect(result!.relationships).not.toContainEqual({
      srcName: 'UseCase.create',
      dstName: 'UseCase.create',
      predicate: 'CALLS',
      phpCallKind: 'member',
    });
  });

  it('records class heritage in the order PHP looks a method up', () => {
    const result = parseFile(
      '/repo/Child.php',
      `<?php
namespace App;
class Child extends Base implements Named
{
    use Loud, Quiet;
}
      `,
    );

    expect(result?.receiverHeritage).toEqual([
      ['Child', 'Loud'],
      ['Child', 'Quiet'],
      ['Child', 'Base'],
      ['Child', 'Named'],
    ]);
  });

  it('records the heritage of interfaces, traits and enums', () => {
    const result = parseFile(
      '/repo/Heritage.php',
      `<?php
namespace App;
interface Child extends First, Second {}
trait Outer { use Inner; }
enum Status: string implements HasLabel
{
    use Labels;
    case Open = 'open';
}
      `,
    );

    expect(result?.relationships.filter(rel => rel.predicate === 'EXTENDS')).toEqual([
      { srcName: 'Child', dstName: 'First', predicate: 'EXTENDS' },
      { srcName: 'Child', dstName: 'Second', predicate: 'EXTENDS' },
      { srcName: 'Outer', dstName: 'Inner', predicate: 'EXTENDS' },
      { srcName: 'Status', dstName: 'HasLabel', predicate: 'EXTENDS' },
      { srcName: 'Status', dstName: 'Labels', predicate: 'EXTENDS' },
    ]);
  });

  it('qualifies a static call with the class it names', () => {
    const result = parseFile(
      '/repo/Child.php',
      `<?php
class Child extends Base
{
    public function run($class): void
    {
        Other::make();
        self::helper();
        static::helper();
        parent::run($class);
        \\App\\Other::make();
        $class::make();
    }
}
      `,
    );

    expect(result?.relationships.filter(rel => rel.predicate === 'CALLS')).toEqual([
      { srcName: 'Child.run', dstName: 'Other.make', predicate: 'CALLS', phpCallKind: 'static' },
      { srcName: 'Child.run', dstName: 'Child.helper', predicate: 'CALLS', phpCallKind: 'static' },
      { srcName: 'Child.run', dstName: 'Base.run', predicate: 'CALLS', phpCallKind: 'static' },
      // A static call never reaches a function, whatever class it names.
      { srcName: 'Child.run', dstName: 'make', predicate: 'CALLS', phpCallKind: 'static', memberCall: true },
    ]);
  });

  it('keeps a bare static call when self or parent has no class to name', () => {
    const result = parseFile(
      '/repo/Orphan.php',
      `<?php
class Orphan
{
    public function run(): void { parent::boot(); }
}
function outside(): void { self::boot(); }
      `,
    );

    expect(result?.relationships.filter(rel => rel.predicate === 'CALLS')).toEqual([
      { srcName: 'Orphan.run', dstName: 'boot', predicate: 'CALLS', phpCallKind: 'static', memberCall: true },
      { srcName: 'outside', dstName: 'boot', predicate: 'CALLS', phpCallKind: 'static', memberCall: true },
    ]);
  });

  it('preserves bare-name fallback when the receiver type is unknown', () => {
    const result = parseFile(
      '/repo/Runner.php',
      `<?php
function run($service): void
{
    $service->create();
}
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toContainEqual({
      srcName: 'run',
      dstName: 'create',
      predicate: 'CALLS',
      phpCallKind: 'member',
      // A method of that name, never a function (#1020).
      memberCall: true,
    });
  });

  it('resolves nullable declared types', () => {
    // `?Service` parses as (optional_type (named_type (name))), not named_type.
    // Matching only the latter dropped every nullable dependency to a bare name.
    const result = parseFile(
      '/repo/Nullable.php',
      `<?php
final class Nullable
{
    private ?Service $service;

    public function __construct(private ?Repository $repository) {}

    public function run(?Logger $logger): void
    {
        $this->service->create();
        $this->repository->find();
        $logger->write();
    }
}
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toEqual(
      expect.arrayContaining([
        { srcName: 'Nullable.run', dstName: 'Service.create', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'Nullable.run', dstName: 'Repository.find', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'Nullable.run', dstName: 'Logger.write', predicate: 'CALLS', phpCallKind: 'member' },
      ]),
    );
  });

  it('resolves typed parameters on plain functions, not just methods', () => {
    // function_definition is a separate node from method_declaration; rooting the
    // parameter query at the latter alone left top-level functions untyped.
    const result = parseFile(
      '/repo/Standalone.php',
      `<?php
function run(Service $service, ?Logger $logger): void
{
    $service->create();
    $logger->write();
}
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toEqual(
      expect.arrayContaining([
        { srcName: 'run', dstName: 'Service.create', predicate: 'CALLS', phpCallKind: 'member' },
        { srcName: 'run', dstName: 'Logger.write', predicate: 'CALLS', phpCallKind: 'member' },
      ]),
    );
  });

  it('leaves union-typed receivers as bare names', () => {
    // A union has no single receiver type to attribute the call to, so the bare
    // name is the honest answer rather than an arbitrary pick of one member.
    const result = parseFile(
      '/repo/Union.php',
      `<?php
final class Union
{
    public function run(Service|Repository $either): void
    {
        $either->create();
    }
}
      `,
    );

    expect(result).not.toBeNull();
    expect(result!.relationships).toContainEqual({
      srcName: 'Union.run',
      dstName: 'create',
      predicate: 'CALLS',
      phpCallKind: 'member',
      memberCall: true,
    });
  });

  it(
    'scopes every declaration in a large file without rescanning the top level',
    { timeout: 3_000 },
    () => {
      // Resolving each definition's namespace by rescanning the file's top-level
      // nodes is O(definitions x nodes). This file is ordinary, valid PSR-12 and
      // well under the 1 MB ingest cap, but took ~13s to parse that way against
      // ~150ms now — and a 16k-declaration file took over three minutes, which
      // pins a parse worker with no per-file timeout.
      const count = 4_000;
      let source = '<?php\nnamespace App\\Support;\n';
      for (let i = 0; i < count; i += 1) source += `function helper${i}($a) { return $a; }\n`;

      const result = parseFile('/repo/big.php', source)!;

      const scoped = result.entities.filter((e) => e.packageScope === 'App\\Support');
      expect(scoped).toHaveLength(count);
    },
  );

  it('scopes declarations by the nearest preceding unbraced namespace', () => {
    // The binary search must land on the *last* declaration starting before the
    // node, not the first or the nearest by distance.
    const result = parseFile(
      '/repo/Sequential.php',
      `<?php
namespace First;
function alpha() {}
namespace Second;
function beta() {}
namespace Third;
function gamma() {}
`,
    )!;

    const scopeOf = (name: string) =>
      result.entities.find((e) => e.name === name)?.packageScope;
    expect(scopeOf('alpha')).toBe('First');
    expect(scopeOf('beta')).toBe('Second');
    expect(scopeOf('gamma')).toBe('Third');
  });
});
