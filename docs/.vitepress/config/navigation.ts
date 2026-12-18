import type { DefaultTheme } from 'vitepress'
import { documentationLink, type DocumentationLocale } from './locale-paths'

export type { DocumentationLocale } from './locale-paths'

type Labels = {
  nav: {
    install: string
    guide: string
    cli: string
    foundation: string
    harness: string
    changelog: string
    contributing: string
  }
  groups: {
    gettingStarted: string
    cli: string
    guide: string
    skills: string
    features: string
    modules: string
    srs: string
    workflow: string
  }
  pages: Record<string, string>
  interface: {
    outline: string
    previous: string
    next: string
    appearance: string
    lightMode: string
    darkMode: string
    menu: string
    returnToTop: string
    changeLanguage: string
    skipToContent: string
    search: string
    searchEmpty: string
    searchReset: string
    searchBack: string
    footerMessage: string
  }
}

const labels: Record<DocumentationLocale, Labels> = {
  en: {
    nav: {
      install: 'Install',
      guide: 'Guide',
      cli: 'CLI',
      foundation: 'SaaS foundation',
      harness: 'Development harness',
      changelog: 'Changelog',
      contributing: 'Contributing'
    },
    groups: {
      gettingStarted: 'Getting Started',
      cli: 'CLI Commands',
      guide: 'Guide',
      skills: 'Harness skills',
      features: 'SaaS foundation',
      modules: 'Application add-ons',
      srs: 'Harness · SRS',
      workflow: 'Harness · Workflow'
    },
    pages: {
      installHarness: 'Set up the harness',
      installation: 'Installation',
      setupPaths: 'CLI or assistant setup',
      developmentTools: 'Development Tools',
      quickStart: 'Quick Start',
      firstProject: 'First Project',
      firstTicket: 'Shipping Your First Ticket',
      projectStructure: 'Project Structure',
      topology: 'Monorepo vs Multirepo',
      impactValidation: 'Impact-aware validation',
      dependencySecurity: 'Dependency security',
      agentCoexistence: 'Agent Coexistence',
      routedDelegation: 'Routed Delegation',
      hostCapabilities: 'Host Capabilities',
      localProfiles: 'Local Execution Profiles',
      localSetup: 'Local Execution Setup',
      localQualification: 'Local Execution Qualification',
      localRouting: 'Adaptive Local/Cloud Routing',
      executionCandidates: 'Execution Candidates',
      executionRequirements: 'Execution Requirements',
      executionPlanning: 'Execution Planning',
      executionBudgets: 'Execution Budgets',
      executionReplanning: 'Execution Replanning',
      executionExplanations: 'Execution Explanations',
      executionCalibration: 'Execution Calibration',
      workflowSystem: 'Workflow System',
      skillsSystem: 'Skills System',
      moduleSystem: 'Module System',
      updatingProjects: 'Updating Projects',
      overview: 'Overview',
      coreSkills: 'Core Skills',
      toolSkills: 'Tool Skills',
      creatingSkills: 'Creating Skills',
      builtIn: 'Built-in capabilities',
      rbac: 'RBAC and tenancy',
      yourTools: 'Connect your tools',
      email: 'Email',
      storage: 'Storage',
      analytics: 'Analytics',
      pwa: 'Installable app (PWA)',
      moduleOverview: 'Module overview',
      centralization: 'One source of truth',
      lifecycle: 'Lifecycle',
      walkthrough: 'Walkthrough',
      scannerFindings: 'Scanner findings',
      troubleshooting: 'Troubleshooting',
      introduction: 'Introduction',
      sevenStatuses: '7-Status System',
      complexity: 'Complexity System',
      aiRules: 'AI Rules',
      github: 'GitHub Integration'
    },
    interface: {
      outline: 'On this page',
      previous: 'Previous page',
      next: 'Next page',
      appearance: 'Appearance',
      lightMode: 'Switch to light theme',
      darkMode: 'Switch to dark theme',
      menu: 'Menu',
      returnToTop: 'Return to top',
      changeLanguage: 'Change language',
      skipToContent: 'Skip to content',
      search: 'Search',
      searchEmpty: 'No results found',
      searchReset: 'Reset search',
      searchBack: 'Close search',
      footerMessage: 'Released under the MIT License.'
    }
  },
  fr: {
    nav: {
      install: 'Installer',
      guide: 'Guide',
      cli: 'CLI',
      foundation: 'Fondation SaaS',
      harness: 'Harness de développement',
      changelog: 'Journal des versions',
      contributing: 'Contribuer'
    },
    groups: {
      gettingStarted: 'Bien démarrer',
      cli: 'Commandes CLI',
      guide: 'Guide',
      skills: 'Skills du harness',
      features: 'Fondation SaaS',
      modules: 'Extensions applicatives',
      srs: 'Harness · SRS',
      workflow: 'Harness · Workflow'
    },
    pages: {
      installHarness: 'Installer le harness',
      installation: 'Installation',
      setupPaths: 'Installation par CLI ou assistant',
      developmentTools: 'Outils de développement',
      quickStart: 'Démarrage rapide',
      firstProject: 'Premier projet',
      firstTicket: 'Livrer votre premier ticket',
      projectStructure: 'Structure du projet',
      topology: 'Monorepo ou multirepo',
      impactValidation: "Validation adaptée à l'impact",
      dependencySecurity: 'Sécurité des dépendances',
      agentCoexistence: 'Coexistence des agents',
      routedDelegation: 'Délégation routée',
      hostCapabilities: "Capacités de l'hôte",
      localProfiles: "Profils d'exécution locale",
      localSetup: "Installation de l'exécution locale",
      localQualification: "Qualification de l'exécution locale",
      localRouting: 'Routage local/cloud adaptatif',
      executionCandidates: "Candidats d'exécution",
      executionRequirements: "Exigences d'exécution",
      executionPlanning: "Planification de l'exécution",
      executionBudgets: "Budgets d'exécution",
      executionReplanning: 'Replanification',
      executionExplanations: 'Explication des décisions',
      executionCalibration: 'Calibration',
      workflowSystem: 'Workflow de livraison',
      skillsSystem: 'Système de skills',
      moduleSystem: 'Système de modules',
      updatingProjects: 'Mettre un projet à jour',
      overview: "Vue d'ensemble",
      coreSkills: 'Skills principaux',
      toolSkills: 'Skills outils',
      creatingSkills: 'Créer un skill',
      builtIn: 'Capacités incluses',
      rbac: 'RBAC et multi-tenant',
      yourTools: 'Connecter vos outils',
      email: 'E-mail',
      storage: 'Stockage',
      analytics: 'Analytics',
      pwa: 'Application installable (PWA)',
      moduleOverview: "Vue d'ensemble du module",
      centralization: 'Une source de vérité',
      lifecycle: 'Cycle de vie',
      walkthrough: 'Parcours guidé',
      scannerFindings: 'Résultats du scanner',
      introduction: 'Introduction',
      sevenStatuses: 'Workflow à 7 statuts',
      complexity: 'Système de complexité',
      aiRules: 'Règles des agents',
      github: 'Intégration GitHub',
      troubleshooting: 'Dépannage'
    },
    interface: {
      outline: 'Sur cette page',
      previous: 'Page précédente',
      next: 'Page suivante',
      appearance: 'Apparence',
      lightMode: 'Passer au thème clair',
      darkMode: 'Passer au thème sombre',
      menu: 'Menu',
      returnToTop: 'Retour en haut',
      changeLanguage: 'Changer de langue',
      skipToContent: 'Aller au contenu',
      search: 'Rechercher',
      searchEmpty: 'Aucun résultat trouvé',
      searchReset: 'Réinitialiser la recherche',
      searchBack: 'Fermer la recherche',
      footerMessage: 'Publié sous licence MIT.'
    }
  }
}

const prefixPath = (locale: DocumentationLocale, path: string): string => (locale === 'fr' ? `/fr${path}` : path)

const item = (locale: DocumentationLocale, text: string, link: string, translatedRoutes: readonly string[]): DefaultTheme.SidebarItem => ({
  text,
  link: documentationLink(locale, link, translatedRoutes)
})

const createSidebar = (locale: DocumentationLocale, translatedRoutes: readonly string[]): DefaultTheme.Sidebar => {
  const { groups, pages } = labels[locale]
  const group = (text: string, items: DefaultTheme.SidebarItem[]): DefaultTheme.SidebarItem[] => [{ text, items }]
  const page = (text: string, link: string): DefaultTheme.SidebarItem => item(locale, text, link, translatedRoutes)

  return {
    [prefixPath(locale, '/getting-started/')]: group(groups.gettingStarted, [
      page(pages.installHarness, '/getting-started/install-harness'),
      page(pages.installation, '/getting-started/installation'),
      page(pages.setupPaths, '/getting-started/setup-paths'),
      page(pages.developmentTools, '/getting-started/tools'),
      page(pages.quickStart, '/getting-started/quick-start'),
      page(pages.firstProject, '/getting-started/first-project'),
      page(pages.firstTicket, '/getting-started/shipping-first-ticket')
    ]),
    [prefixPath(locale, '/cli/')]: group(
      groups.cli,
      ['new', 'update', 'resume', 'status', 'security', 'agents', 'docs', 'modules', 'skill', 'srs', 'feedback', 'tools', 'workflow', 'worktree', 'ci', 'uninstall'].map((command) =>
        page(`sf ${command}`, `/cli/sf-${command}`)
      )
    ),
    [prefixPath(locale, '/guide/')]: group(groups.guide, [
      page(pages.projectStructure, '/guide/project-structure'),
      page(pages.topology, '/guide/monorepo-vs-multirepo'),
      page(pages.impactValidation, '/guide/impact-aware-validation'),
      page(pages.dependencySecurity, '/guide/dependency-security'),
      page(pages.agentCoexistence, '/guide/agent-coexistence'),
      page(pages.routedDelegation, '/guide/routed-delegation'),
      page(pages.hostCapabilities, '/guide/host-capabilities'),
      page(pages.localProfiles, '/guide/local-execution-profiles'),
      page(pages.localSetup, '/guide/local-execution-setup'),
      page(pages.localQualification, '/guide/local-execution-qualification'),
      page(pages.localRouting, '/guide/local-cloud-routing'),
      page(pages.executionCandidates, '/guide/execution-candidates'),
      page(pages.executionRequirements, '/guide/execution-requirements'),
      page(pages.executionPlanning, '/guide/execution-planning'),
      page(pages.executionBudgets, '/guide/execution-budgets'),
      page(pages.executionReplanning, '/guide/execution-replanning'),
      page(pages.executionExplanations, '/guide/execution-explanations'),
      page(pages.executionCalibration, '/guide/execution-calibration'),
      page(pages.workflowSystem, '/guide/workflow-system'),
      page(pages.skillsSystem, '/guide/skills-system'),
      page(pages.moduleSystem, '/guide/module-system'),
      page(pages.updatingProjects, '/guide/updating-projects')
    ]),
    [prefixPath(locale, '/skills/')]: group(groups.skills, [
      page(pages.overview, '/skills/overview'),
      page(pages.coreSkills, '/skills/core-skills'),
      page(pages.toolSkills, '/skills/tool-skills'),
      page(pages.creatingSkills, '/skills/creating-skills')
    ]),
    [prefixPath(locale, '/features/')]: group(groups.features, [page(pages.builtIn, '/features/built-in'), page(pages.rbac, '/features/rbac'), page(pages.yourTools, '/features/your-tools')]),
    [prefixPath(locale, '/modules/')]: group(groups.modules, [
      page(pages.email, '/modules/email'),
      page(pages.storage, '/modules/storage'),
      page(pages.analytics, '/modules/analytics'),
      page(pages.pwa, '/modules/pwa')
    ]),
    [prefixPath(locale, '/srs/')]: group(groups.srs, [
      page(pages.moduleOverview, '/modules/srs'),
      page(pages.centralization, '/srs/centralization'),
      page(pages.lifecycle, '/srs/lifecycle'),
      page(pages.walkthrough, '/srs/walkthrough'),
      page(pages.scannerFindings, '/srs/scanner-findings')
    ]),
    [prefixPath(locale, '/workflow/')]: group(groups.workflow, [
      page(pages.introduction, '/workflow/introduction'),
      page(pages.sevenStatuses, '/workflow/7-status-system'),
      page(pages.complexity, '/workflow/complexity-system'),
      page(pages.aiRules, '/workflow/ai-rules'),
      page(pages.github, '/workflow/github-integration')
    ])
  }
}

export const createThemeConfig = (locale: DocumentationLocale, translatedRoutes: string[] = ['/']): DefaultTheme.Config => {
  const { nav, interface: ui } = labels[locale]

  return {
    logo: '/icon.svg',
    nav: [
      { text: nav.install, link: documentationLink(locale, '/getting-started/install-harness', translatedRoutes) },
      { text: nav.guide, link: documentationLink(locale, '/guide/project-structure', translatedRoutes) },
      { text: nav.cli, link: documentationLink(locale, '/cli/sf-new', translatedRoutes) },
      {
        text: nav.foundation,
        items: [
          { text: labels[locale].pages.builtIn, link: documentationLink(locale, '/features/built-in', translatedRoutes) },
          { text: labels[locale].pages.rbac, link: documentationLink(locale, '/features/rbac', translatedRoutes) },
          { text: labels[locale].groups.modules, link: documentationLink(locale, '/modules/email', translatedRoutes) }
        ]
      },
      {
        text: nav.harness,
        items: [
          { text: labels[locale].pages.workflowSystem, link: documentationLink(locale, '/guide/workflow-system', translatedRoutes) },
          { text: labels[locale].pages.agentCoexistence, link: documentationLink(locale, '/guide/agent-coexistence', translatedRoutes) },
          { text: labels[locale].pages.routedDelegation, link: documentationLink(locale, '/guide/routed-delegation', translatedRoutes) },
          { text: labels[locale].pages.executionPlanning, link: documentationLink(locale, '/guide/execution-planning', translatedRoutes) },
          { text: labels[locale].pages.skillsSystem, link: documentationLink(locale, '/skills/overview', translatedRoutes) },
          { text: 'SRS', link: documentationLink(locale, '/modules/srs', translatedRoutes) },
          { text: labels[locale].pages.yourTools, link: documentationLink(locale, '/features/your-tools', translatedRoutes) }
        ]
      },
      {
        text: 'v1.5.0',
        items: [
          { text: nav.changelog, link: documentationLink(locale, '/changelog', translatedRoutes) },
          { text: labels[locale].pages.troubleshooting, link: documentationLink(locale, '/troubleshooting', translatedRoutes) },
          { text: nav.contributing, link: documentationLink(locale, '/contributing/development', translatedRoutes) }
        ]
      },
      { component: 'LocaleSwitch', props: { locale, translatedRoutes } }
    ],
    sidebar: createSidebar(locale, translatedRoutes),
    outline: { label: ui.outline },
    docFooter: { prev: ui.previous, next: ui.next },
    darkModeSwitchLabel: ui.appearance,
    lightModeSwitchTitle: ui.lightMode,
    darkModeSwitchTitle: ui.darkMode,
    sidebarMenuLabel: ui.menu,
    returnToTopLabel: ui.returnToTop,
    langMenuLabel: ui.changeLanguage,
    skipToContentLabel: ui.skipToContent,
    i18nRouting: false,
    socialLinks: [{ icon: 'github', link: 'https://github.com/DiamondForgeFr/SaasFoundryAI' }],
    search: {
      provider: 'local',
      options: {
        translations: {
          button: { buttonText: ui.search, buttonAriaLabel: ui.search },
          modal: {
            noResultsText: ui.searchEmpty,
            resetButtonTitle: ui.searchReset,
            backButtonTitle: ui.searchBack
          }
        }
      }
    },
    footer: {
      message: ui.footerMessage,
      copyright: 'Copyright © 2026 DiamondForge'
    }
  }
}
