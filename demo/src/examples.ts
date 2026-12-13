import { t } from './i18n';
export interface Example {
  id: string;
  label: string;
  description: string;
  source: string;
}

export const examples: Example[] = [
  {
    id: 'closures',
    label: t.closuresLabel,
    description: t.closuresDescription,
    source: `// ${t.counterComment}
function createCounter(label, initial = 0) {
  let value = initial;

  return {
    next: () => ++value,
    describe: () => \`\${label}: \${value}\`,
  };
}

const counter = createCounter('hello, vm', 40);
console.log('${t.first} →', counter.next());
console.log('${t.second} →', counter.next());
console.log(counter.describe());

// ${t.loopComment}
const callbacks = [];
for (let i = 0; i < 3; i++) {
  callbacks.push(() => i);
}
console.log('${t.captured} →', callbacks.map(fn => fn()));
`,
  },
  {
    id: 'classes',
    label: t.classesLabel,
    description: t.classesDescription,
    source: `class Wallet {
  #balance = 0;

  constructor(owner) {
    this.owner = owner;
  }

  deposit(amount) {
    this.#balance += amount;
    return this;
  }

  get balance() {
    return this.#balance;
  }

  describe() {
    return \`\${this.owner}${t.balance}¥\${this.#balance}\`;
  }
}

const wallet = new Wallet('${t.owner}');
wallet.deposit(100).deposit(42);
console.log(wallet.describe());
console.log('${t.getter} →', wallet.balance);
console.log('${t.instance} →', wallet instanceof Wallet);
`,
  },
  {
    id: 'async',
    label: t.asyncLabel,
    description: t.asyncDescription,
    source: `async function computeScore(name, scores) {
  const values = await Promise.resolve(scores);
  const total = values.reduce((sum, score) => sum + score, 0);
  return { name, total, average: total / values.length };
}

async function main() {
  console.log('${t.start}');
  const result = await computeScore('JavaScript', [88, 94, 100]);
  console.log('${t.subject} →', result.name);
  console.log('${t.sum} →', result.total);
  console.log('${t.average} →', result.average);
  console.log('${t.done}');
}

main().catch(error => console.error(error.message));
`,
  },
  {
    id: 'iteration',
    label: t.iterationLabel,
    description: t.iterationDescription,
    source: `function* fibonacci(count) {
  let current = 0n;
  let next = 1n;

  for (let i = 0; i < count; i++) {
    yield current;
    [current, next] = [next, current + next];
  }
}

const sequence = [...fibonacci(12)];
console.log('${t.fibonacci} →');
console.log(sequence.map(value => value.toString()).join(', '));

let large = 9007199254740991n;
const previous = large++;
console.log('${t.increment} →', previous, '→', large);
console.log('${t.exact} →', large + 1n);
`,
  },
  {
    id: 'es6-compatibility',
    label: t.es6Label,
    description: t.es6Description,
    source: `// ${t.babelComment}
const [first, ...rest] = new Set([1, 2, 3]);
console.log('${t.destructure} →', first, rest.join(', '));

// ${t.parameterComment}
function parameterScopes(value = 1, read = () => value) {
  var value = 2;
  return [read(), value].join(', ');
}
console.log('${t.parameters} →', parameterScopes());

class Parent {
  static answer() {
    return 42;
  }
}
class Child extends Parent {}
console.log('${t.inheritance} →', Child.answer());

// ${t.templateComment}
function tag(strings) {
  return strings;
}
function readTemplate() {
  return tag\`value=\${42}\`;
}
const template = readTemplate();
console.log('${t.reuse} →', template === readTemplate());
console.log('${t.frozen} →', Object.isFrozen(template), Object.isFrozen(template.raw));
`,
  },
];
