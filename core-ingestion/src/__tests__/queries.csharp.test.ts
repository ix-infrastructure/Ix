// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it, vi } from 'vitest';

import { parseFile } from '../index.js';
import { SupportedLanguages } from '../languages.js';

// tree-sitter-c-sharp is a regular dependency, so these tests never skip.

const SAMPLE = `using System.Collections.Generic;
using Acme.Data;

namespace Acme.Services
{
    public interface IGreeter
    {
        string Greet(string name);
    }

    public class Base { }

    public class Service : Base, IGreeter
    {
        private Repository repo;

        public Service(Repository repo)
        {
            this.repo = repo;
        }

        public int Count { get; set; }

        public string Greet(string name)
        {
            var w = new Widget();
            repo?.Save(w);
            return Format(name);
        }

        private static string Format(string s) => s.Trim();
    }

    public struct Point { }

    public enum Color { Red, Green }

    public record User(string Name, int Age);
}
`;

function parse() {
  const failures: string[] = [];
  const result = parseFile('/repo/src/Service.cs', SAMPLE, {
    onFailure: failure => failures.push(failure.message),
  });
  expect(failures).toEqual([]);
  expect(result).not.toBeNull();
  return result!;
}

const relationships = (predicate: string) => parse().relationships
  .filter(rel => rel.predicate === predicate)
  .map(rel => `${rel.srcName} -> ${rel.dstName}`);

describe('C# queries', () => {
  it('detects C# by extension', () => {
    expect(parse().language).toBe(SupportedLanguages.CSharp);
  });

  it('captures the namespace, types, methods and properties', () => {
    const names = parse().entities.map(entity => `${entity.kind}:${entity.container ?? ''}:${entity.name}`);
    expect(names).toEqual(expect.arrayContaining([
      'module::Acme.Services',
      'interface::IGreeter',
      'method:IGreeter:Greet',
      'class::Base',
      'class::Service',
      'method:Service:Greet',
      'method:Service:Format',
      'function:Service:Count',
      'class::Point',
      'class::Color',
      'class::User',
    ]));
  });

  it('captures using directives as imports', () => {
    expect(relationships('IMPORTS')).toEqual(expect.arrayContaining([
      'Service.cs -> System.Collections.Generic',
      'Service.cs -> Acme.Data',
    ]));
  });

  it('captures the base class and the implemented interface', () => {
    expect(relationships('EXTENDS')).toEqual(expect.arrayContaining([
      'Service -> Base',
      'Service -> IGreeter',
    ]));
  });

  it('captures direct, null-conditional and constructor calls', () => {
    expect(relationships('CALLS')).toEqual(expect.arrayContaining([
      'Service.Greet -> Format',
      'Service.Greet -> Save',
      'Service.Greet -> Widget',
    ]));
  });

  it('captures a parameter type as a reference', () => {
    expect(relationships('REFERENCES')).toContain('Service -> Repository');
  });
});

describe('C# conditional compilation', () => {
  const parseSource = (source: string) => parseFile('/repo/src/Cond.cs', source, { budgetMs: 0 })!;
  const edges = (source: string, predicate: string) => parseSource(source).relationships
    .filter(rel => rel.predicate === predicate)
    .map(rel => `${rel.srcName} -> ${rel.dstName}`);

  it('reads imports in every branch', () => {
    const source = '#if A\nusing Xunit;\n#elif B\nusing MSTest.Framework;\n#else\nusing NUnit.Framework;\n#endif\nclass C { }\n';
    for (const text of [source, source.replace(/\n/g, '\r\n')]) {
      expect(edges(text, 'IMPORTS').sort()).toEqual([
        'Cond.cs -> MSTest.Framework', 'Cond.cs -> NUnit.Framework', 'Cond.cs -> Xunit',
      ]);
    }
  });

  it('reads members and calls in #else, nested groups included, on their own lines', () => {
    const source = `class C {
#if A
  void First() { One(); }
#else
#if B
  void Second() { Two(); }
#else
  void Third() { Three(); }
#endif
#endif
}
`;
    expect(edges(source, 'CALLS')).toEqual(expect.arrayContaining([
      'C.First -> One', 'C.Second -> Two', 'C.Third -> Three',
    ]));
    expect(parseSource(source).entities.find(entity => entity.name === 'Third')?.lineStart).toBe(8);
  });

  it('reads each branch of a split expression on its own, without joining them', () => {
    const source = `class C {
  bool M() {
    return
#if A
      Alpha
#else
      (Beta)
#endif
    ;
  }
  bool N(int v) {
    return Check(
#if A
      One(v)
#else
      Two(v)
#endif
    );
  }
}
`;
    expect(parseSource(source).hasParseErrors).toBeUndefined();
    expect(edges(source, 'CALLS').sort()).toEqual(['C.N -> Check', 'C.N -> One', 'C.N -> Two']);
  });

  it('reads an #else that contains a split expression', () => {
    const source = `class C {
#if A
  void F() { One(); }
#else
  void G() {
    Check(
#if B
      1
#else
      2
#endif
    );
    Two();
  }
#endif
}
`;
    expect(edges(source, 'CALLS').sort()).toEqual(['C.F -> One', 'C.G -> Check', 'C.G -> Two']);
  });

  it('keeps the class when branches open a brace each and the file has a syntax error', () => {
    const source = `class C {
  void G() {
#if A
    if (Alpha()) {
#else
    if (Beta()) {
#endif
      Two();
    }
  }
  void H() { }
  void Z() { Go(; }
}
`;
    const { entities } = parseSource(source);
    expect(entities.filter(entity => entity.name === 'C')).toHaveLength(1);
    expect(entities.filter(entity => ['G', 'H'].includes(entity.name)).map(entity => entity.container)).toEqual(['C', 'C']);
    expect(edges(source, 'CALLS')).toEqual(expect.arrayContaining(['C.G -> Alpha', 'C.G -> Beta', 'C.G -> Two']));
  });

  it('reads the other branches when one of them is not code', () => {
    const source = `class C {
#if A
  void Aa() { Alpha(); }
#elif B
  void Bb() { Beta(); }
#else
  this isn't code (
#endif
}
`;
    expect(edges(source, 'CALLS').sort()).toEqual(['C.Aa -> Alpha', 'C.Bb -> Beta']);
  });

  it('reads every group of a file with many, each declaration once', () => {
    const groups = Array.from({ length: 100 }, (_, i) => `#if A\n  void F${i}() { }\n#else\n  void E${i}() { }\n#endif\n`);
    const source = `class C {\n  bool S() { return\n#if A\n 1 >\n#else\n 2 >\n#endif\n 0; }\n${groups.join('')}}\n`;
    const methods = parseSource(source).entities.filter(entity => /^[EF]\d+$/.test(entity.name));
    expect(methods).toHaveLength(200);
    expect(new Set(methods.map(entity => `${entity.container}.${entity.name}`)).size).toBe(200);
  });

  it('reads #else in a file that has a syntax error elsewhere', () => {
    const source = '#if A\nusing Xunit;\n#else\nusing NUnit.Framework;\n#endif\nclass C { void M() { Go(; } }\n';
    expect(edges(source, 'IMPORTS')).toContain('Cond.cs -> NUnit.Framework');
  });

  const names = (source: string) => parseSource(source).entities
    .filter(entity => entity.kind !== 'file')
    .map(entity => `${entity.kind} ${entity.container ? `${entity.container}.` : ''}${entity.name}`);
  /** `lines` under `#if` and `#else`, each directive on its own line. */
  const either = (first: string, second: string) => `#if A\n${first}\n#else\n${second}\n#endif\n`;

  it('reads a declaration once when only its attributes or modifiers differ', () => {
    const attributes = `${either('[Foo]', '[Bar]')}public class C : B { void M() { X(); } }\n`;
    expect(names(attributes)).toEqual(['class C', 'method C.M']);
    expect(edges(attributes, 'EXTENDS')).toEqual(['C -> B']);
    expect(names(`${either('public', 'internal')}class C { }\n`)).toEqual(['class C']);
    expect(names(`class C {\n${either('[T1]', '[T2]')}void M() { }\n}\n`)).toEqual(['class C', 'method C.M']);
  });

  it('is not misled by a directive inside a comment or a string', () => {
    const body = `class C {\n${either('void F() { }', 'void G() { }')}}\n`;
    const expected = ['class C', 'method C.F', 'method C.G'];
    expect(names(`/*\n#if A\n*/\n${body}`)).toEqual(expected);
    expect(names(body.replace('void F() { }', 'void F() { }\n/*\n#endif\n*/'))).toEqual(expected);
    expect(names(`class S { string s = @"\n#if A\n"; }\n${body}`)).toEqual(['class S', ...expected]);
  });

  it('reads a brace that opens and closes under the same condition', () => {
    const rest = 'void Bb() { }\nvoid Cc() { }\n}\n';
    const source = `class C {\nvoid Aa() {\n${either('using (Foo()) {', 'Bar();')}Body();\n#if A\n}\n#endif\n}\n${rest}`;
    expect(names(source)).toEqual(['class C', 'method C.Aa', 'method C.Bb', 'method C.Cc']);
    expect(edges(source, 'CALLS').sort()).toEqual(['C.Aa -> Bar', 'C.Aa -> Body', 'C.Aa -> Foo']);
    expect(parseSource(source).hasParseErrors).toBeUndefined();
  });

  it('does not nest a class in the one it is the alternative to', () => {
    const source = `${either('public class FooFx : A1 {', 'public class FooCore : A2 {')}void Mm() { Xx(); }\n}\n`;
    expect(names(source)).toEqual(['class FooFx', 'class FooCore', 'method FooFx.Mm']);
    expect(edges(source, 'EXTENDS')).toEqual(['FooFx -> A1', 'FooCore -> A2']);
    expect(edges(source, 'CALLS')).toEqual(['FooFx.Mm -> Xx']);
  });

  it('reads a base list that differs by branch', () => {
    const source = `class C\n${either(': One', ': Two')}{ }\n`;
    expect(names(source)).toEqual(['class C']);
    expect(edges(source, 'EXTENDS')).toEqual(['C -> One', 'C -> Two']);
  });

  it('reads every branch of a long chain', () => {
    const chain = Array.from({ length: 40 }, (_, i) => `#${i === 0 ? 'if' : 'elif'} A${i}\nvoid F${i}() { }\n`).join('');
    const parsed = names(`class C {\n${chain}#endif\n}\n`);
    expect(parsed).toEqual(['class C', ...Array.from({ length: 40 }, (_, i) => `method C.F${i}`)]);
  });

  it('keeps the file, and says it is incomplete, when time runs out', () => {
    const chain = Array.from({ length: 9 }, (_, i) => `#${i === 0 ? 'if' : 'elif'} A${i}\nvoid F${i}() { }\n`).join('');
    // Every look at the clock takes a second, so half of the budget is gone after a round or two.
    let seconds = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++seconds * 1000);
    const parsed = parseFile('/repo/src/Big.cs', `class C {\n${chain}#endif\nvoid Z() { }\n}\n`, { budgetMs: 10_000 });
    clock.mockRestore();
    const found = parsed?.entities.map(entity => entity.name);
    expect(found).toEqual(expect.arrayContaining(['C', 'F0', 'F1', 'Z']));
    expect(found).not.toContain('F8');
    expect(parsed?.hasParseErrors).toBe(true);
  });

  it('reports a syntax error in a skipped branch, and only there', () => {
    const prose = `class C {\n${either('void F() { }', 'This was removed (see Foo(bar)) and class Old { }')}}\n`;
    expect(parseSource(prose).hasParseErrors).toBe(true);
    expect(parseSource(`class C {\n${either('void F() { }', 'void G() { }')}}\n`).hasParseErrors).toBeUndefined();
  });
});
