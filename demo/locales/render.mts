import zh from './zh-CN.json' with { type: 'json' }
import en from './en.json' with { type: 'json' }

const base = 'https://momeak9.github.io/script-vm-next/'
const pages = {
  'zh-CN': {
    ...zh, lang: 'zh-CN', locale: 'zh_CN', canonical: base,
    otherPath: 'en/', otherLang: 'en', otherName: 'English',
    guideFile: 'playground.zh-CN.md', runtimeFile: 'runtime-assembly.zh-CN.md',
    pluginsFile: 'build-tool-plugins.md', compatFile: 'compatibility.zh-CN.md',
  },
  en: {
    ...en, lang: 'en', locale: 'en_US', canonical: base + 'en/',
    otherPath: '', otherLang: 'zh-CN', otherName: '简体中文',
    guideFile: 'playground.md', runtimeFile: 'runtime-assembly.md',
    pluginsFile: 'build-tool-plugins.en.md', compatFile: 'compatibility.md',
  },
}

function structuredData(t: typeof pages.en, version: string) {
  const url = t.canonical
  const page = { '@id': url + '#webpage' }
  const site = { '@id': url + '#website' }
  const software = { '@id': url + '#software' }
  const faq = [
    [t.uploadQuestion, t.uploadAnswer],
    [t.vmQuestion, t.vmAnswer],
    [t.syntaxQuestion, t.syntaxAnswer + t.matrixText + t.period],
    [t.pluginQuestion, t.pluginAnswer + t.pluginText + t.period],
    [t.sandboxQuestion, t.sandboxAnswer],
    [t.npmQuestion, t.npmAnswer],
  ]
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      { ...site, '@type': 'WebSite', url, name: 'script-vm-next', inLanguage: t.lang },
      { ...page, '@type': 'WebPage', url, name: t.title, description: t.description,
        inLanguage: t.lang, isPartOf: site, mainEntity: software },
      { ...software, '@type': 'SoftwareApplication', url, name: 'script-vm-next',
        applicationCategory: 'DeveloperApplication', operatingSystem: 'Web browser',
        softwareVersion: version, description: t.overview, sameAs: 'https://github.com/MoMeak9/script-vm-next',
        image: base + 'images/social-preview.png', featureList: [t.localTitle, t.autoTitle, t.inspectTitle],
        mainEntityOfPage: page },
      { '@id': url + '#faq', '@type': 'FAQPage', inLanguage: t.lang, isPartOf: page,
        mainEntity: faq.map(([name, text]) => ({ '@type': 'Question', name, acceptedAnswer: { '@type': 'Answer', text } })) },
    ],
  }).replaceAll('<', '\\u003c')
}

// Render before Vite rewrites asset URLs. Both languages work without client JS.
export function renderPage(template: string, language: keyof typeof pages, version: string) {
  const copy = pages[language]
  const messages = {
    ...copy,
    release: copy.release.replace('{version}', version),
    npmAnswer: copy.npmAnswer.replace('{version}', version),
  }
  return template.replace(/{{(\w+)}}/g, (_, key) => {
    if (key === 'structuredData') return structuredData(messages, version)
    const text = messages[key as keyof typeof messages]
    if (typeof text !== 'string') throw new Error(`Missing ${language} translation: ${key}`)
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  })
}
