// Copyright 2026 Ix Infrastructure Inc.

import { describe, expect, it } from 'vitest';

import { parseFile } from '../index.js';
import { languageFromPath, SupportedLanguages } from '../languages.js';

describe('YAML parsing', () => {
  it('recognizes .yaml and .yml as YAML', () => {
    expect(languageFromPath('/repo/docker-compose.yaml')).toBe(SupportedLanguages.YAML);
    expect(languageFromPath('/repo/docker-compose.yml')).toBe(SupportedLanguages.YAML);
  });

  it('parses nested config keys from .yaml files', () => {
    const result = parseFile(
      '/repo/docker-compose.yaml',
      [
        'services:',
        '  api:',
        '    image: ix/api:latest',
        '    environment:',
        '      PORT: 8090',
      ].join('\n'),
    );

    expect(result).not.toBeNull();
    expect(result!.language).toBe(SupportedLanguages.YAML);
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'services',
      kind: 'config_entry',
      language: SupportedLanguages.YAML,
    }));
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'api',
      kind: 'config_entry',
      container: 'services',
    }));
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'PORT',
      kind: 'config_entry',
      container: 'environment',
    }));
    expect(result!.relationships).toContainEqual({
      srcName: 'docker-compose.yaml',
      dstName: 'services',
      predicate: 'CONTAINS',
    });
    expect(result!.relationships).toContainEqual({
      srcName: 'services',
      dstName: 'api',
      predicate: 'CONTAINS',
    });
    expect(result!.relationships).toContainEqual({
      srcName: 'environment',
      dstName: 'PORT',
      predicate: 'CONTAINS',
    });
  });

  it('parses list item mappings from .yml files', () => {
    const result = parseFile(
      '/repo/pipeline.yml',
      [
        'jobs:',
        '  - name: build',
        '    image: node:20',
      ].join('\n'),
    );

    expect(result).not.toBeNull();
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'name',
      kind: 'config_entry',
      container: 'jobs',
    }));
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'image',
      kind: 'config_entry',
      container: 'jobs',
    }));
  });

  it('recognizes Dockerfile names and parses stages plus stage imports', () => {
    expect(languageFromPath('/repo/Dockerfile')).toBe(SupportedLanguages.Dockerfile);
    expect(languageFromPath('/repo/docker/prod.dockerfile')).toBe(SupportedLanguages.Dockerfile);

    const result = parseFile(
      '/repo/Dockerfile',
      [
        'FROM node:20 AS build',
        'WORKDIR /app',
        'COPY package.json ./',
        'RUN npm ci \\',
        '  --omit=dev',
        'FROM nginx:alpine',
        'COPY --from=build /app/dist /usr/share/nginx/html',
      ].join('\n'),
    );

    expect(result).not.toBeNull();
    expect(result!.language).toBe(SupportedLanguages.Dockerfile);
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'build',
      kind: 'config',
      language: SupportedLanguages.Dockerfile,
    }));
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'node:20',
      kind: 'module',
      container: 'build',
    }));
    expect(result!.entities).toContainEqual(expect.objectContaining({
      name: 'copy:--from=build',
      kind: 'config_entry',
      container: 'stage-1',
    }));
    expect(result!.relationships).toContainEqual({
      srcName: 'build',
      dstName: 'node:20',
      predicate: 'IMPORTS',
    });
    expect(result!.relationships).toContainEqual({
      srcName: 'stage-1',
      dstName: 'build',
      predicate: 'IMPORTS',
    });
    expect(result!.chunks).toContainEqual(expect.objectContaining({
      name: 'run',
      chunkKind: 'docker_instruction',
      lineStart: 4,
      lineEnd: 5,
    }));
  });

  it('reads the image and the stage name of a FROM with --platform', () => {
    const result = parseFile(
      '/repo/Dockerfile',
      [
        'FROM --platform=$BUILDPLATFORM golang:1.24 AS build',
        'RUN go build -o /app',
        'FROM --platform=linux/amd64 alpine:3.20',
        'COPY --from=build /app /app',
      ].join('\n'),
    );

    const named = (kind: string) => result!.entities.filter((e) => e.kind === kind).map((e) => e.name);
    expect(named('config')).toEqual(['build', 'stage-1']);
    expect(named('module')).toEqual(['golang:1.24', 'alpine:3.20']);
    expect(result!.relationships).toContainEqual({ srcName: 'build', dstName: 'golang:1.24', predicate: 'IMPORTS' });
    expect(result!.relationships).toContainEqual({ srcName: 'stage-1', dstName: 'build', predicate: 'IMPORTS' });
  });

  it('keeps a heredoc body inside the Dockerfile instruction that opens it', () => {
    const result = parseFile(
      '/repo/Dockerfile',
      [
        'FROM python:3.13 AS app',
        "RUN python3 <<'PY'",
        'from pathlib import Path',
        'print(Path.cwd())',
        'PY',
        'COPY <<-ONE <<TWO /etc/app/',
        'user nobody;',
        '\tONE',
        '--from=web',
        'TWO',
        'RUN cat <<MISSING',
        'EXPOSE 80',
      ].join('\n'),
    );

    const placed = result!.entities
      .filter((e) => e.kind !== 'file')
      .map((e) => [e.kind, e.name, e.container, e.lineStart, e.lineEnd]);
    expect(placed).toEqual([
      ['config', 'app', undefined, 1, 1],
      ['module', 'python:3.13', 'app', 1, 1],
      ['config_entry', 'run', 'app', 2, 5],
      ['config_entry', 'copy:<<-ONE', 'app', 6, 10],
      ['config_entry', 'run', 'app', 11, 11],
      ['config_entry', 'expose', 'app', 12, 12],
    ]);
    expect(result!.relationships.filter((r) => r.predicate === 'IMPORTS')).toEqual([
      { srcName: 'app', dstName: 'python:3.13', predicate: 'IMPORTS' },
    ]);
  });

  it('skips comments and blank lines inside a continued Dockerfile instruction', () => {
    const result = parseFile(
      '/repo/Dockerfile',
      [
        '# a comment does not continue \\',
        'FROM debian AS base',
        'RUN apt-get install -y \\',
        '    # needed for the build',
        '    curl git \\',
        '',
        '    make',
        'USER app',
      ].join('\n'),
    );

    const placed = result!.entities
      .filter((e) => e.kind.startsWith('config'))
      .map((e) => [e.name, e.lineStart, e.lineEnd]);
    expect(placed).toEqual([['base', 2, 2], ['run', 3, 7], ['user', 8, 8]]);
  });

  it('continues Dockerfile lines with the character that `# escape=` sets', () => {
    const result = parseFile(
      '/repo/Dockerfile',
      [
        '# syntax=docker/dockerfile:1',
        '# escape=`',
        'FROM mcr.microsoft.com/windows/servercore:ltsc2022 AS build',
        'RUN curl -o app.zip `',
        '    https://example.com/app.zip',
        'WORKDIR C:\\out\\',
        '',
        'FROM mcr.microsoft.com/windows/nanoserver:ltsc2022 AS final',
        'COPY --from=build C:\\app C:\\app',
      ].join('\n'),
    );

    const placed = result!.entities
      .filter((e) => e.kind.startsWith('config'))
      .map((e) => [e.name, e.container, e.lineStart, e.lineEnd]);
    expect(placed).toEqual([
      ['build', undefined, 3, 3],
      ['run', 'build', 4, 5],
      ['workdir', 'build', 6, 6],
      ['final', undefined, 8, 8],
      ['copy:--from=build', 'final', 9, 9],
    ]);
  });

  it('does not continue a Dockerfile line that ends in two backslashes', () => {
    const result = parseFile('/repo/Dockerfile', ['FROM base AS app', 'WORKDIR C:\\\\', 'USER app'].join('\n'));

    const placed = result!.entities
      .filter((e) => e.kind.startsWith('config'))
      .map((e) => [e.name, e.lineStart, e.lineEnd]);
    expect(placed).toEqual([['app', 1, 1], ['workdir', 2, 2], ['user', 3, 3]]);
  });
});
