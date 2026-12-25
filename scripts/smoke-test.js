import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { customizeProject } from '../index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const cliRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(cliRoot, '..');

const templateSources = {
  ts: process.env.TEMPLATE_TS_DIR || path.join(workspaceRoot, 'backend-ts-starter'),
  js: process.env.TEMPLATE_JS_DIR || path.join(workspaceRoot, 'backend'),
};

const templates = ['ts', 'js'];
const databases = ['postgres', 'mongodb'];
const eventBuses = ['redis', 'rabbitmq', 'kafka'];

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', 'logs']);

function copyTemplate(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.smoke-tmp-')) continue;
    if (entry.name === '.env' || entry.name === '.env.production') continue;
    fs.cpSync(path.join(srcDir, entry.name), path.join(destDir, entry.name), {
      recursive: true,
      filter: (source) => {
        const base = path.basename(source);
        return !SKIP_DIRS.has(base);
      },
    });
  }
}

function listFiles(dir, ext) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(full, ext));
    } else if (!ext || entry.name.endsWith(ext)) {
      results.push(full);
    }
  }
  return results;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function verifyCombination(targetDir, combo, sourceDir) {
  const { template, database, eventBus, includeMetrics = true } = combo;
  const ext = template === 'ts' ? 'ts' : 'js';

  // 1. package.json integrity & dependency pruning
  const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8'));
  const deps = pkg.dependencies || {};
  const devDeps = pkg.devDependencies || {};
  const scripts = pkg.scripts || {};

  if (database === 'postgres') {
    assert(fs.existsSync(path.join(targetDir, 'prisma')), 'Missing prisma/ directory');
    assert(!deps.mongoose, 'mongoose should be removed for postgres');
    assert(!fs.existsSync(path.join(targetDir, `src/core/config/mongoose.${ext}`)), 'mongoose config should be removed');
    assert(!fs.existsSync(path.join(targetDir, `src/modules/auth/models/user.model.${ext}`)), 'mongoose user model should be removed');
  } else {
    assert(!fs.existsSync(path.join(targetDir, 'prisma')), 'prisma/ should be removed for mongodb');
    assert(!deps['@prisma/client'], '@prisma/client should be removed for mongodb');
    assert(!deps.prisma && !devDeps.prisma, 'prisma CLI should be removed for mongodb');
    assert(!pkg.prisma, 'package.json#prisma should be removed for mongodb');
    assert(!scripts.prisma, 'scripts.prisma should be removed for mongodb');
    assert(scripts['db:seed'], 'scripts.db:seed should be set for mongodb');

    const dockerfile = fs.readFileSync(path.join(targetDir, 'Dockerfile'), 'utf8');
    assert(!/prisma/i.test(dockerfile), 'Dockerfile still references prisma for mongodb');
    const expectedCopy = template === 'ts' ? '/app/dist' : '/app/src';
    assert(new RegExp(`^COPY\\s+.*${expectedCopy.replace('/', '\\/')}`, 'm').test(dockerfile), `Dockerfile missing COPY for ${expectedCopy}`);
    const ci = fs.readFileSync(path.join(targetDir, '.github/workflows/ci.yml'), 'utf8');
    assert(!/prisma/i.test(ci), 'ci.yml still references prisma for mongodb');

    for (const file of listFiles(path.join(targetDir, 'src'), `.${ext}`)) {
      const content = fs.readFileSync(file, 'utf8');
      assert(!/import\s+\{\s*prisma\s*\}\s+from\s+/.test(content), `Leftover prisma import in ${path.relative(targetDir, file)}`);
      assert(!/\bprisma\.\$(?:queryRaw|connect|disconnect)\b/.test(content), `Leftover prisma client call in ${path.relative(targetDir, file)}`);
    }
  }

  // 2. Event bus pruning & dualModeEventBus wiring
  const dualBus = fs.readFileSync(path.join(targetDir, `src/core/events/dualModeEventBus.${ext}`), 'utf8');
  if (eventBus === 'redis') {
    assert(!deps.amqplib && !deps.kafkajs, 'amqplib/kafkajs should be removed for redis');
    assert(!fs.existsSync(path.join(targetDir, 'src/core/events/providers')), 'providers/ should be removed for redis');
    assert(dualBus.includes('redisEventBus'), 'dualModeEventBus should use redisEventBus');
  } else if (eventBus === 'rabbitmq') {
    assert(!deps.redis && !deps.kafkajs, 'redis/kafkajs should be removed for rabbitmq');
    assert(!fs.existsSync(path.join(targetDir, `src/core/events/providers/kafka.bus.${ext}`)), 'kafka.bus should be removed');
    assert(dualBus.includes('rabbitMQEventBus') && !dualBus.includes('redisEventBus'), 'dualModeEventBus should use rabbitMQEventBus');
  } else if (eventBus === 'kafka') {
    assert(!deps.redis && !deps.amqplib, 'redis/amqplib should be removed for kafka');
    assert(!fs.existsSync(path.join(targetDir, `src/core/events/providers/rabbitmq.bus.${ext}`)), 'rabbitmq.bus should be removed');
    assert(dualBus.includes('kafkaEventBus') && !dualBus.includes('redisEventBus'), 'dualModeEventBus should use kafkaEventBus');
  }

  // 3. Optional metrics/docs pruning check
  if (!includeMetrics) {
    const appContent = fs.readFileSync(path.join(targetDir, `src/app.${ext}`), 'utf8');
    assert(!/swagger|metricsMiddleware|metricsCollector|metricsToPrometheus|\/metrics|register\./.test(appContent), 'Leftover metrics/swagger references in src/app');
  }

  // 4. Syntax / type-check
  if (template === 'js') {
    for (const file of listFiles(path.join(targetDir, 'src'), '.js')) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    }
  } else {
    const sourceNodeModules = path.join(sourceDir, 'node_modules');
    if (fs.existsSync(sourceNodeModules)) {
      const tscBin = path.join(sourceNodeModules, 'typescript', 'bin', 'tsc');
      execFileSync(process.execPath, [tscBin, '--noEmit'], { cwd: targetDir, stdio: 'pipe' });
    } else {
      console.log('   ⚠️ Skipping tsc --noEmit (source node_modules not installed)');
    }
  }
}

function main() {
  const tempDirsToClean = [];
  let passed = 0;
  let failed = 0;

  try {
    for (const template of templates) {
      const sourceDir = templateSources[template];
      if (!fs.existsSync(sourceDir)) {
        throw new Error(`Template source not found: ${sourceDir}`);
      }

      // Place TS smoke copies inside sourceDir so tsc resolves node_modules without symlinks
      const parentForTemplate = template === 'ts' && fs.existsSync(path.join(sourceDir, 'node_modules'))
        ? sourceDir
        : os.tmpdir();
      const tempRoot = fs.mkdtempSync(path.join(parentForTemplate, template === 'ts' ? '.smoke-tmp-' : 'base-backend-smoke-'));
      tempDirsToClean.push(tempRoot);

      for (const database of databases) {
        for (const eventBus of eventBuses) {
          const label = `${template} + ${database} + ${eventBus}`;
          const targetDir = path.join(tempRoot, `${template}-${database}-${eventBus}`);
          try {
            copyTemplate(sourceDir, targetDir);
            customizeProject(targetDir, {
              projectName: `smoke-${template}-${database}-${eventBus}`,
              template,
              database,
              eventBus,
              includeTesting: true,
              includeMetrics: true,
            });
            verifyCombination(targetDir, { template, database, eventBus }, sourceDir);
            console.log(`✅ PASS: ${label}`);
            passed++;
          } catch (err) {
            console.error(`❌ FAIL: ${label}\n   ${err.message}`);
            if (err.stdout) console.error(err.stdout.toString());
            if (err.stderr) console.error(err.stderr.toString());
            failed++;
          }
        }
      }

      // Also verify optional-feature stripping (includeTesting: false, includeMetrics: false)
      const optLabel = `${template} + mongodb + kafka (no tests, no metrics)`;
      const optDir = path.join(tempRoot, `${template}-minimal`);
      try {
        copyTemplate(sourceDir, optDir);
        customizeProject(optDir, {
          projectName: `smoke-${template}-minimal`,
          template,
          database: 'mongodb',
          eventBus: 'kafka',
          includeTesting: false,
          includeMetrics: false,
        });
        verifyCombination(optDir, { template, database: 'mongodb', eventBus: 'kafka', includeMetrics: false }, sourceDir);
        console.log(`✅ PASS: ${optLabel}`);
        passed++;
      } catch (err) {
        console.error(`❌ FAIL: ${optLabel}\n   ${err.message}`);
        if (err.stdout) console.error(err.stdout.toString());
        if (err.stderr) console.error(err.stderr.toString());
        failed++;
      }
    }
  } finally {
    for (const dir of tempDirsToClean) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log(`\nSmoke-test matrix complete: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main();
