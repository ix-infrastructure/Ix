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
    .sort((a, b) => a.lineStart - b.lineStart)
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
    expect(names(prose)).toEqual(['class C', 'method C.F']);
    expect(parseSource(`class C {\n${either('void F() { }', 'void G() { }')}}\n`).hasParseErrors).toBeUndefined();
  });

  it('reads a branch nested in a group whose condition is tested again elsewhere', () => {
    const source = `#if NET\nclass X {\n#if DEBUG\nvoid A1() { One(); }\n#else\nvoid B1() { Two(); }\n#endif\n}\n#endif\n`
      + '#if WIN\n#if NET\nclass P { }\n#else\nclass Q { }\n#endif\n#endif\n';
    expect(names(source)).toEqual(['class X', 'method X.A1', 'method X.B1', 'class P', 'class Q']);
    expect(edges(source, 'CALLS')).toEqual(['X.A1 -> One', 'X.B1 -> Two']);
  });

  it('keeps a branch that is not code from spoiling the others', () => {
    const source = `class C {\n${either('void F1() { }', '} stray')}#if B\nvoid F2() { }\n#else\nvoid G2() { Call2(); }\n#endif\n}\n`;
    expect(names(source)).toEqual(['class C', 'method C.F1', 'method C.F2', 'method C.G2']);
    expect(edges(source, 'CALLS')).toEqual(['C.G2 -> Call2']);
  });

  it('keeps the class when a brace closes in the #else of the negated condition', () => {
    const source = `class C {\nvoid M() {\n${either('if (Aa()) {', 'Bbb();')}Body();\n#if !A\nNope();\n#else\n}\n#endif\n}\nvoid N() { }\n}\n`;
    expect(names(source)).toEqual(['class C', 'method C.M', 'method C.N']);
    expect(edges(source, 'CALLS').sort()).toEqual(['C.M -> Aa', 'C.M -> Bbb', 'C.M -> Body', 'C.M -> Nope']);
    expect(parseSource(source).hasParseErrors).toBeUndefined();
  });

  it('gives a class named in a branch the base list it shares', () => {
    const source = `${either('public class Foo', 'public class Bar')}: Base { void M() { } }\n`;
    expect(edges(source, 'EXTENDS')).toEqual(['Foo -> Base', 'Bar -> Base']);
    expect(names(source)).toEqual(['class Foo', 'class Bar', 'method Foo.M']);
  });

  it('declares nothing from prose', () => {
    const source = `class C {\n${either('void F1() { }', "this isn't code (")}void Mid() { Go(); }\n}\n`;
    expect(names(source)).toEqual(['class C', 'method C.F1', 'method C.Mid']);
    expect(edges(source, 'REFERENCES')).toEqual([]);
    expect(parseSource(source).hasParseErrors).toBe(true);
  });

  it('keeps the code of a branch that has one syntax error', () => {
    const source = `class C {\n${either('void F() { }', 'void G() { Two(); }\nvoid H() { Go(; }')}}\n`;
    expect(names(source)).toEqual(['class C', 'method C.F', 'method C.G', 'method C.H']);
    expect(edges(source, 'CALLS')).toContain('C.G -> Two');
  });

  it('reads a target-typed new in a branch', () => {
    const source = `class C { void M() { Foo x =\n${either('Make();', 'new(1);')}} }\n`;
    expect(edges(source, 'CALLS').sort()).toEqual(['C.M -> Foo', 'C.M -> Make']);
  });

  it('reads every branch in a configuration that can exist', () => {
    const source = `class C {\nvoid M() {\n#if A\nusing (Aa()) {\n#elif B\nBbb();\n#else\nCcc();\n#endif\nBody();\n${either('}', 'Done();')}}\n`
      + '#if A\nvoid L1() { }\n#elif B\nvoid L2() { }\n#else\nvoid L3() { Call3(); }\n#endif\n}\n';
    expect(names(source)).toEqual(['class C', 'method C.M', 'method C.L1', 'method C.L2', 'method C.L3']);
    expect(edges(source, 'CALLS')).toContain('C.L3 -> Call3');
  });

  it.each([
    ['A && !(B || C) == true', '!A'], ['(A == B) != C', 'A'], ['true', 'false'], ['not a condition', 'A'],
  ])('reads both sides of #if %s and #elif %s', (first, second) => {
    const source = `class C {\n#if ${first}\nvoid F() { }\n#elif ${second} // why\nvoid G() { }\n#else\nvoid H() { }\n#endif\n}\n`;
    expect(names(source)).toEqual(['class C', 'method C.F', 'method C.G', 'method C.H']);
  });

  it('finds the one bad branch among many without a parse for each', () => {
    const groups = Array.from({ length: 200 }, (_, i) => either(`void F${i}() { }`, i === 120 ? "this isn't code (" : `void E${i}() { }`)).join('');
    // Every look at the clock takes a second; one parse per branch would need over 200.
    let seconds = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++seconds * 1000);
    const parsed = parseFile('/repo/src/Many.cs', `class C {\n${groups}}\n`, { budgetMs: 100_000 });
    clock.mockRestore();
    expect(parsed?.entities.filter(entity => /^E\d+$/.test(entity.name))).toHaveLength(199);
  });

  it('keeps the class when branches contradict and the file has another error', () => {
    const source = `class C {\n#if A\nvoid F1() {\n#endif\n#if !A\nvoid G1() {\n#endif\nBody(); }\nvoid Z1() { Q1(); }\nvoid Y1() { Go1(; }\n}\n`;
    expect(names(source)).toEqual(['class C', 'method C.F1', 'method C.G1', 'method C.Z1', 'method C.Y1']);
  });

  it('gives a call in a branch to the method it is compiled in', () => {
    const source = `class C {\n${either('void F(int a) {', 'void G(string a) {')}Shared();\n${either('OnlyF();', 'OnlyG();')}}\n}\n`;
    expect(edges(source, 'CALLS')).toEqual(['C.F -> Shared', 'C.F -> OnlyF', 'C.G -> OnlyG']);
  });

  it('gives a type used in a branch to the field, delegate or class that uses it', () => {
    const source = `class C {\n${either('', 'delegate void D(Alpha a);\nBeta b;')}void M() { }\n}\n`;
    expect(edges(source, 'REFERENCES')).toEqual(['D -> Alpha', 'C -> Beta']);
  });

  it('keeps a range in order when a primary constructor shares its parameters', () => {
    const { chunks } = parseSource(`${either('record Foo', 'record Bar')}(int x);\n`);
    expect(chunks.filter(chunk => chunk.name === 'Bar').length).toBeGreaterThan(0);
    for (const chunk of chunks) {
      expect(chunk.lineEnd).toBeGreaterThanOrEqual(chunk.lineStart);
      expect(chunk.endByte).toBeGreaterThan(chunk.startByte);
    }
  });

  it('reads directives indented or ended in any way the grammar accepts', () => {
    const source = `class C {\n${either('void F() { }', 'void G() { }')}}\n`;
    const expected = ['class C', 'method C.F', 'method C.G'];
    for (const indent of ['\f', '\v', '\u00A0', '\u3000']) expect(names(source.replace(/#/g, `${indent}#`))).toEqual(expected);
    for (const end of ['\r', '\r\n', '\u2028', '\u0085']) expect(names(source.replace(/\n/g, end))).toEqual(expected);
  });

  it('reads a file with thousands of groups and a syntax error', () => {
    const groups = Array.from({ length: 3000 }, (_, i) => either(`void F${i}() { Go(); }`, `void E${i}() { Go2(); }`)).join('');
    const parsed = parseFile('/repo/src/Many.cs', `class C {\n${groups}void Z() { Go(; }\n}\n`);
    expect(parsed?.entities.filter(entity => entity.container === 'C')).toHaveLength(6001);
  }, 30_000);

  it('gives members their class when only #else has its header', () => {
    const source = `${either('', 'class Foo {')}void M() { Go(); }\n${either('', '}')}`;
    expect(names(source)).toEqual(['class Foo', 'method Foo.M']);
    expect(edges(source, 'CALLS')).toEqual(['Foo.M -> Go']);
  });

  it('puts the declaration that spans the shared code first', () => {
    const source = `#if !A\nclass C : X {\n#else\nclass C : Y {\n#endif\nvoid M() { Go(); }\n#if A\n}\n#endif\n#if !A\n}\n#endif\n`;
    const { entities, chunks } = parseSource(source);
    expect(entities.filter(entity => entity.name === 'C').map(entity => [entity.lineStart, entity.lineEnd])[0]).toEqual([2, 11]);
    const starts = chunks.map(chunk => chunk.startByte);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('follows a condition from an empty branch to the groups that repeat it', () => {
    const source = `${either('', 'class Foo {')}void M() { Go(); }\n${either('class Dummy { }', '}')}`;
    expect(names(source)).toEqual(['class Foo', 'method Foo.M', 'class Dummy']);
  });

  it('keeps what it has read when time runs out over a bad branch', () => {
    const groups = Array.from({ length: 50 }, (_, i) => `#if A${i}\nvoid F${i}() { }\n#else\n${i === 20 ? "this isn't code (" : `void E${i}() { }`}\n#endif\n`).join('');
    let seconds = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++seconds * 1000);
    const parsed = parseFile('/repo/src/Slow.cs', `class C {\n${groups}}\n`, { budgetMs: 12_000 });
    clock.mockRestore();
    expect(parsed?.entities.filter(entity => /^E\d+$/.test(entity.name)).length).toBeGreaterThan(40);
    expect(parsed?.hasParseErrors).toBe(true);
  });

  it('reports an error a branch causes in the code after it', () => {
    expect(parseSource(`class C {\n${either('int a = 1;', 'int a =')}void Z() { Zz(); }\n}\n`).hasParseErrors).toBe(true);
    expect(parseSource(`class C {\n${either('void F() { }', 'void G() { Gg(); } }')}}\n`).hasParseErrors).toBe(true);
  });

  it('reads a group whose #endif is not typed yet', () => {
    const source = 'class C {\nvoid B() { }\n#if A\nvoid F() { }\n#else\nvoid G() { Two(); }\n}\nclass D { void H() { } }\n';
    expect(names(source)).toEqual(['class C', 'method C.B', 'method C.F', 'method C.G', 'class D', 'method D.H']);
    expect(edges(source, 'CALLS')).toEqual(['C.G -> Two']);
    expect(names(source.replace('#else\nvoid G() { Two(); }\n', ''))).toEqual(['class C', 'method C.B', 'method C.F', 'class D', 'method D.H']);
  });

  it('survives a syntax error in a very long expression', () => {
    const source = `class C {\nstring y = (1 @@ 2)${' + "a"'.repeat(12_000)};\n${either('void F() { }', 'void G() { }')}}\n`;
    for (const text of [source, source.replace(/#.*/g, '')]) {
      const parsed = parseSource(text);
      expect(parsed?.entities.some(entity => entity.name === 'C')).toBe(true);
      expect(parsed?.hasParseErrors).toBe(true);
    }
  });

  it('keeps the class when unrelated symbols each open the same method', () => {
    const source = 'class C {\nvoid Z() { }\n#if NET472\nvoid F(int a) {\n#endif\n#if NET6_0\nvoid G(string a) {\n#endif\nBody();\n}\nvoid H() { Cc(); }\n}\n';
    expect(names(source).sort()).toEqual(['class C', 'method C.F', 'method C.G', 'method C.H', 'method C.Z']);
    expect(edges(source, 'CALLS')).toContain('C.H -> Cc');
  });

  it('does not trust first branches that contradict each other, even without errors', () => {
    // One brace too many and one too few cancel out.
    const source = `class T {\n${either('', 'class Shim {').replaceAll('A', 'B')}void M0() { }\n#if !B\n}\n#endif\nvoid M2() {\n#if !A\nlock (x) {\n#else\nK2();\n#endif\nQ2();\n#if A\nW2();\n#else\n}\n#endif\n}\nvoid Last() { }\n}\n`;
    expect(names(source)).toEqual(['class T', 'class T.Shim', 'method Shim.M0', 'method T.M2', 'method T.Last']);
    expect(edges(source, 'CALLS').sort()).toEqual(['T.M2 -> K2', 'T.M2 -> Q2', 'T.M2 -> W2']);
  });

  it('keeps the class of methods in a branch that is only half typed', () => {
    const source = `class C {\nvoid A0() { }\n${either('void F() { Aa(); }', 'void G() { Bb(); }\nvoid G2() { Dd(); if (x) {')}void H() { Cc(); }\n}\n`;
    expect(names(source)).toContain('method C.G');
    expect(edges(source, 'CALLS')).toContain('C.G -> Bb');
    expect(edges(source, 'CALLS').filter(edge => edge.endsWith('-> Dd') && !edge.startsWith('C'))).toEqual([]);
  });

  it('treats a branch with only comments and directives as empty', () => {
    const source = `${either('// nothing here\n#pragma warning disable 1\n/* or\nhere */', 'class Foo {')}void M() { Aa(); }\n#if !A\n}\n#endif\n`;
    expect(names(source)).toEqual(['class Foo', 'method Foo.M']);
    expect(edges(source, 'CALLS')).toEqual(['Foo.M -> Aa']);
  });

  it('keeps every readable branch when many have an error of their own', () => {
    const groups = Array.from({ length: 200 }, (_, i) => either(`void F${i}() { }`, `void E${i}() { Go2()${i % 5 ? '' : ')'}; }`)).join('');
    let seconds = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++seconds * 1000);
    const parsed = parseFile('/repo/src/Bad.cs', `class C {\n${groups}}\n`, { budgetMs: 100_000 });
    clock.mockRestore();
    expect(parsed?.entities.filter(entity => /^E\d+$/.test(entity.name))).toHaveLength(200);
    expect(parsed?.hasParseErrors).toBe(true);
  });

  it.each(['needs porting', 'TODO: fix this'])('makes no function of "%s" in a method', words => {
    const source = `class C {\nvoid M() {\n${either('Aa();', words)}Eee();\nFff();\n}\n}\n`;
    expect(names(source)).toEqual(['class C', 'method C.M']);
    expect(edges(source, 'CALLS').sort()).toEqual(['C.M -> Aa', 'C.M -> Eee', 'C.M -> Fff']);
  });

  it('keeps the calls around a missing semicolon in a branch', () => {
    for (const body of ['{ Ii(); Jj() }', '{\nIi();\nJj()\n}', '{\nIi()\nvar x = Jj();\n}']) {
      const source = `class C {\n${either('void F() { }', `void Hh() ${body}`)}}\n`;
      expect(edges(source, 'CALLS').sort()).toEqual(['C.Hh -> Ii', 'C.Hh -> Jj']);
    }
  });

  it('reads a file inside one #if when an #endif further in is missing', () => {
    const source = '#if A\nclass C {\nvoid F() { Aa(); }\nvoid M() {\n#if B\nBb();\n#else\nCc();\n}\nvoid Last() { Dd(); }\n}\n#endif\n';
    expect(names(source)).toEqual(['class C', 'method C.F', 'method C.M', 'method C.Last']);
    expect(edges(source, 'CALLS').sort()).toEqual(['C.F -> Aa', 'C.Last -> Dd', 'C.M -> Bb', 'C.M -> Cc']);
  });

  it('reads a file inside one #if with an error like any other file', () => {
    const body = 'class C {\nvoid F() { Aa(); }\nvoid M() { if (x { Bb(); }\nvoid N() { Cc(); }\n}\n';
    const source = `#if A\n${body}#endif\n`;
    expect(names(source)).toEqual(names(body));
    expect(edges(source, 'CALLS')).toEqual(edges(body, 'CALLS'));
  });

  it('chooses among groups inside a skipped branch as it does in the file', () => {
    const opposite = '#if A\nclass C { }\n#else\nclass D2 {\n#if X\nvoid G(int a) {\n#endif\n#if !X\nvoid H(string a) {\n#endif\nK1();\n}\nvoid N() { K6(); }\n}\n#endif\n';
    expect(names(opposite).sort()).toEqual(['class C', 'class D2', 'method D2.G', 'method D2.H', 'method D2.N']);
    const empty = `#if A\nclass F { }\n#else\n${either('', 'class Foo {').replaceAll('A', 'B')}void M() { K1(); }\n${either('', '}').replaceAll('A', 'B')}#endif\n`;
    expect(names(empty)).toEqual(['class F', 'class Foo', 'method Foo.M']);
    expect(edges(empty, 'CALLS')).toEqual(['Foo.M -> K1']);
  });

  it('gives a call in nested branches to the method that is there with it', () => {
    const source = '#if !A\n#else\nclass T1 {\n#endif\n#if !A\nclass T2 {\n#endif\n#if !B\nvoid M3(int a) {\n#endif\n#if !(!B)\nvoid M4(string a) {\n#endif\n#if !(A && D)\nK5();\n#else\n#if B\nK7();\n#endif\n#endif\n}\n}\n';
    expect(edges(source, 'CALLS').filter(edge => edge.endsWith('-> K7'))).toEqual(['T1.M4 -> K7']);
  });

  it('keeps every #else when an error has nothing to do with the symbols', () => {
    const groups = Array.from({ length: 200 }, (_, i) => `#if S${i}\nvoid F${i}() {\n#else\nvoid G${i}() {\n#endif\nGo();\n}\n`).join('');
    let seconds = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ++seconds * 1000);
    const parsed = parseFile('/repo/src/Symbols.cs', `class C {\n${groups}void Z() { Go(; }\n}\n`, { budgetMs: 100_000 });
    clock.mockRestore();
    expect(parsed?.entities.filter(entity => /^G\d+$/.test(entity.name))).toHaveLength(200);
  });

  it('survives many conditions that cannot be solved', () => {
    const never = `${Array.from({ length: 28 }, (_, i) => `(S${i} || T${i})`).join(' && ')} && !(${Array.from({ length: 28 }, (_, i) => `(S${i} || T${i})`).join(' && ')})`;
    const groups = Array.from({ length: 600 }, (_, i) => `#if ${never}\nvoid F${i}() { }\n#else\nvoid G${i}() { }\n#endif\n`).join('');
    const parsed = parseFile('/repo/src/Never.cs', `class C {\n${groups}}\n`, { budgetMs: 30_000 });
    expect(parsed?.entities.filter(entity => /^F\d+$/.test(entity.name))).toHaveLength(600);
  }, 30_000);

  it('reads a very long chain in a branch as fast as anywhere else', () => {
    for (const tail of ['', 'Oops(;\n']) {
      const source = `class C {\nvoid M() {\n${either('x.Aa();', `x.Start()${'.Bb(1)'.repeat(2000)};\n${tail}`)}}\n}\n`;
      const parsed = parseFile('/repo/src/Chain.cs', source, { budgetMs: 5_000 });
      expect(parsed?.entities.some(entity => entity.name === 'M')).toBe(true);
      expect(parsed?.relationships.filter(edge => edge.predicate === 'CALLS').map(edge => `${edge.srcName} -> ${edge.dstName}`))
        .toEqual(expect.arrayContaining(['C.M -> Aa', 'C.M -> Bb', 'C.M -> Start']));
    }
  }, 30_000);

  it('keeps what follows a nested group whose first branch is not code', () => {
    const source = `class C {\n${either('int a;', "#if X\nthis isn't code (\n#else\nvoid G2() { Bb(); }\n#endif\nvoid G3() { Ff(); }\nvoid G4() { Hh(); }")}}\n`;
    expect(names(source).sort()).toEqual(['class C', 'method C.G2', 'method C.G3', 'method C.G4']);
    expect(edges(source, 'CALLS').sort()).toEqual(['C.G2 -> Bb', 'C.G3 -> Ff', 'C.G4 -> Hh']);
  });

  it('credits no call to a method made up from prose', () => {
    for (const words of ['TODO: fix this (see bug', "this isn't code ("]) {
      const source = `class C {\n${either('int a;', `${words}\nvoid G3() { Ff(); }`)}}\n`;
      const known = new Set(parseSource(source).entities.map(entity => (entity.container ? `${entity.container}.${entity.name}` : entity.name)));
      const callers = edges(source, 'CALLS').filter(edge => edge.endsWith('-> Ff')).map(edge => edge.split(' ')[0]);
      expect(callers).toHaveLength(1);
      expect(known).toContain(callers[0]);
    }
  });
});
