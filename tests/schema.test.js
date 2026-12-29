import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

test('.actor/actor.json meets Apify metadata constraints and description <= 280 chars', () => {
  const actor = readJson('.actor/actor.json');
  assert.equal(actor.actorSpecification, 1);
  assert.equal(actor.name, 'google-news-rss-pro');
  assert.equal(actor.usesStandbyMode, true);
  assert.equal(actor.minMemoryMbytes, 256);
  assert.equal(actor.input, './input_schema.json');
  assert.equal(actor.output, './output_schema.json');
  assert.equal(actor.storages?.dataset, './dataset_schema.json');
  assert.ok(
    actor.description.length > 0 && actor.description.length <= 280,
    `actor.json description length is ${actor.description.length} (must be <= 280)`,
  );
});

test('.actor/input_schema.json caps maxItems and validates expected fields', () => {
  const input = readJson('.actor/input_schema.json');
  assert.equal(input.schemaVersion, 1);
  assert.ok(Number.isInteger(input.properties.queries.maxItems) && input.properties.queries.maxItems <= 25);
  assert.ok(Number.isInteger(input.properties.topics.maxItems) && input.properties.topics.maxItems <= 8);
  assert.equal(input.properties.resolveRedirectUrl.default, false);
});

test('.actor/output_schema.json, dataset_schema.json, pay_per_event.json, and server.json are valid', () => {
  const output = readJson('.actor/output_schema.json');
  assert.equal(output.actorOutputSchemaVersion, 1);
  assert.ok(output.properties.articles);
  assert.ok(output.properties.querySummaries);
  assert.ok(output.properties.runSummary);

  const dataset = readJson('.actor/dataset_schema.json');
  assert.equal(dataset.actorSpecification, 1);
  assert.ok(dataset.fields.properties.articleId);
  assert.ok(dataset.fields.properties.cleanTitle);
  assert.ok(dataset.fields.properties.diffStatus);

  const ppe = readJson('.actor/pay_per_event.json');
  assert.equal(ppe['actor-start'].eventPriceUsd, 0.002);
  assert.equal(ppe['news-article'].eventPriceUsd, 0.0004);

  const server = readJson('server.json');
  assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(server.packages, undefined);
  assert.equal(server.remotes[0].type, 'streamable-http');
  assert.equal(server.remotes[0].url, 'https://grant-mckinsey--google-news-rss-pro.apify.actor/mcp');
});
