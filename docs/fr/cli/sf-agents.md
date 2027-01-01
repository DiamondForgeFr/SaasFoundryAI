# sf agents

Gérez plusieurs agents de code sur un harness SaaSFoundry existant. Activer un agent ajoute sa prise en charge sans désactiver les autres.

```bash
sf agents enable codex
sf agents enable kimi --scope local
sf agents refresh
sf agents list --json
sf agents enable codex --scope shared
sf agents replace claude-code codex --scope shared
sf agents catalog --json
sf agents route --task bug-fix --json
sf agents delegation status
sf agents adopt codex claude-code --scope shared
# Remplacer la déclaration après avoir examiné l'aperçu d'adoption du dépôt :
sf agents adopt claude-code codex --mode replace --scope shared
# Examiner l'aperçu, puis appliquer exactement ce plan :
sf agents adopt claude-code codex --mode replace --scope shared --apply --plan <plan-id>
```

## Portée et prérequis

Un projet géré possède `.saasfoundry.json`, un fichier d'instructions `AGENTS.md` et `.claude/skills`. Utilisez `sf agents catalog` pour connaître les identifiants d'outils enregistrés : les noms de
modèles ne sont pas des profils d'agent.

`AGENTS.md` est le fichier d'instructions de référence d'un nouveau projet ; le CLI n'écrit plus `CLAUDE.md` ni `CLAUDE.local.md` lors d'une nouvelle installation. Sa présence ne déclare ni Codex ni
aucun autre outil : le manifest et l'inventaire local au checkout font foi. Les profils déclarés n'ajoutent que ce dont leur outil a besoin : `.claude/rules/claude-code.md` pour `claude-code`,
`GEMINI.md` (qui importe `AGENTS.md`) pour `gemini-cli`, les copies `.agents/skills` pour chaque profil déclaré autre que Claude Code, et les [agents de palier](#agents-de-palier) pour `claude-code`
et `codex`. Un point d'entrée personnalisé appartenant à un outil non déclaré, comme un `GEMINI.md` existant, est conservé et n'empêche pas l'activation d'un autre profil.

Le `AGENTS.md` racine se termine par une région générée, délimitée par `<!-- saasfoundry:generated:start -->` et `<!-- saasfoundry:generated:end -->`. `sf update` et `sf agents enable` ne réécrivent
que cette région ; le reste du fichier appartient au projet. Un `AGENTS.md` sans ces marqueurs a été écrit par vous et n'est jamais réécrit.

La région contient ce que tout agent lit avant d'ouvrir un skill : éditions de fichiers et appels shell, lecture du statut du projet, une idée avant sa SRS, le ticket avant le code, le travail d'UI,
l'identité de l'agent de code, les capacités d'exécution, qui construit un ticket (les états du consentement de la
[livraison déléguée des tickets](#livraison-deleguee-des-tickets-sf-agents-delegation)) et les worktrees. Chaque règle n'y figure qu'une fois. Ce qu'un skill, un garde-fou ou la CLI possède déjà est
un renvoi qui nomme le cas qui y envoie l'agent : la procédure de délégation (la route, le brief, l'enregistrement, les reprises) est `reference/delegation.md` du skill `sf-workflow`, le passage d'un
projet au profil `full` est `flows/update.md` du skill `tool-saasfoundry`, et le sens de la ligne `local-ci:` de `sf status` est le document de statut AI Testing. Les copies de skills sous
`.agents/skills/` s'ouvrent sur les capacités d'exécution et un renvoi vers les règles de délégation et de worktree de la région, non sur les règles elles-mêmes. Les trois ponts générés que
`sf update` reconnaît à leurs octets (un `AGENTS.md` au-dessus d'un `CLAUDE.md` qui est le vôtre, sa variante d'adoption, un `CLAUDE.md` au-dessus d'un `AGENTS.md`) gardent leur texte inchangé.

Le `CLAUDE.md` des projets installés avant ce changement est déplacé dans `AGENTS.md` par [`sf update`](/fr/cli/sf-update#claude-md-passe-dans-agents-md-harness-v4) ; `sf agents` lui-même ne déplace
ni ne supprime jamais un fichier d'instructions.

**La portée locale est utilisée par défaut.** Exécutez la commande à la racine d'un checkout Git non bare. La configuration locale écrit les fichiers de découverte des profils déclarés — par exemple
le `GEMINI.md` de Gemini — ainsi que les fichiers `.agents/skills`. Elle stocke l'inventaire personnel et les références validées dans le répertoire Git du checkout. Les fichiers suivis, l'index, la
branche et le manifest partagé restent inchangés. Si une destination suivie doit être modifiée, toute la configuration locale échoue avant d'écrire un fichier. Un fichier suivi identique peut être
réutilisé sans devenir propriété de la configuration locale.

**La portée partagée est explicite.** `--scope shared` enregistre les agents choisis dans le champ facultatif `modules.harness.agents` et produit des fichiers à examiner puis à versionner selon le
workflow normal. Elle fonctionne aussi dans un répertoire géré sans Git. Un ancien manifest dépourvu de ce champ considère Claude Code comme configuré. Partager un agent ne publie pas tous les choix
personnels.

`sf agents adopt` est le point d'entrée pour un dépôt existant qui ne possède pas encore de manifest SaaSFoundry. Par défaut, cette commande ne fait que préparer un aperçu : elle inventorie les
surfaces d'instructions et de skills reconnues, identifie la source qu'elle peut conserver et détaille chaque fichier proposé, prérequis, avertissement et conflit. Elle n'écrit ni fichier, ni
configuration Git, ni exclusion, ni état, ni verrou. L'application exige à la fois `--apply` et l'identifiant exact `--plan <id>` affiché dans l'aperçu. Le plan est recalculé avant l'écriture ; un
identifiant périmé est rejeté si le dépôt a changé.

Ces commandes n'installent aucun runtime, ne modifient ni identifiants ni autorisations et ne certifient pas la découverte native des agents. Les profils sont enregistrés par identifiant d'outil :
`claude-code`, `codex`, `kimi`, `gemini-cli`, `qwen-code` et `generic`. Consultez le catalogue versionné courant avec `sf agents catalog`. Les noms de modèles comme `gpt`, `sonnet` ou `k2` ne sont pas
des identifiants d'agent. Les commandes n'installent pas les runtimes et ne testent pas leur comportement de découverte native.

**Un nom non enregistré est refusé, avec une suggestion quand il ressemble à un nom enregistré.** `enable`, `replace`, `adopt`, `list` (un manifest qui déclare ce nom) et `route --provider` refusent
un nom qu'aucun profil n'enregistre et sortent avec un code non nul. Quand le nom ne diffère d'un identifiant ou d'un nom d'affichage enregistré que par la casse, la ponctuation ou une faute de frappe
(`kimi-code`, `Kimi`, `kimi_code`), le message ajoute `Did you mean kimi?` :

```text
'kimi-code' is not a registered coding agent. Did you mean kimi? Routed coding agents: claude-code, codex, kimi.
```

La suggestion n'est qu'une aide. sf n'accepte, n'infère et n'alias jamais le nom : relancez la commande avec l'identifiant enregistré. Un nom sans correspondance proche, comme `moonshot` ou `gpt-5`,
est refusé sans suggestion.

## Commandes

| Commande                                                             | Comportement                                                                                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `adopt <agents...> [--scope local\|shared]`                          | Prépare un plan par défaut ; ne l'applique qu'avec `--apply --plan <id>`.                                                             |
| `enable <agents...> [--scope local\|shared]`                         | Ajoute la prise en charge dans la portée choisie ; locale par défaut.                                                                 |
| `replace <agents...> [--scope local\|shared]`                        | Remplace exactement la déclaration de cette portée par l'ensemble non vide fourni ; conserve les fichiers.                            |
| `refresh [--scope local\|shared]`                                    | Actualise les instructions de cette portée ; locale par défaut.                                                                       |
| `list`                                                               | Présente les agents partagés, locaux et effectifs ainsi que les fichiers découverts.                                                  |
| `doctor [agents...]`                                                 | Diagnostique les artefacts et les capacités de l'hôte non vérifiées sans modifier de fichier.                                         |
| `route --task <kind> [--provider <agent>]`                           | Indique le modèle et le niveau de raisonnement que la grille d'allocation recommande pour un type de tâche délégué.                   |
| `delegation <allow\|decline\|status\|clear> [--scope shared\|local]` | Enregistre, lit ou retire l'accord du développeur pour déléguer la livraison des tickets à des agents en arrière-plan.                |
| `outcome <record\|mark\|capture\|status-event>`                      | Enregistre ce qu'une délégation routée a coûté et si elle a fait le travail, lui rattache un signal ultérieur, chronomètre un ticket. |
| `routing <adjust\|promote\|report\|reset>`                           | Ajuste le routage d'après ces résultats, partage un déplacement, les rapporte, annule un déplacement.                                 |
| `guard --host <claude-code\|codex>`                                  | Lancée par le hook `PreToolUse` : refuse les appels d'outil qu'un agent ne doit pas faire de lui-même.                                |
| `shell-guard <refuse\|warn\|off\|status>`                            | Enregistre ou lit ce que fait le garde d'une ligne de shell qui n'est pas une commande simple.                                        |
| `kimi-pool install [--dry-run] [--yes]`                              | Écrit les alias de modèle `sf-*` manquants dans votre `config.toml` Kimi Code, après une sauvegarde (voir Kimi Code).                 |

Toutes les commandes acceptent `--json`, sauf `kimi-pool install`, qui affiche le changement. `list` est en lecture seule et indique `not-checked` pour la découverte du runtime.

## Adopter un dépôt existant

Depuis la racine du dépôt, demandez les profils d'outils à prendre en charge :

```bash
sf agents adopt codex claude-code --json
```

Le plan JSON est versionné et contient `planId`, `source`, l'inventaire existant, les actions proposées sur les fichiers, les conflits, les avertissements, les prérequis et `canApply`. L'aperçu
fonctionne sans manifest ; il peut ainsi expliquer ce qui est réutilisable et, en l'absence de workflow, indiquer `sf workflow` comme prérequis. L'application nécessite un `.saasfoundry.json` existant
et valide. L'aperçu n'en crée ni n'en répare jamais.

Lorsque `canApply` vaut `true`, appliquez exactement le plan examiné :

```bash
sf agents adopt codex claude-code --scope local --apply --plan <plan-id>
```

L'adoption locale reste personnelle au checkout et ne modifie aucun fichier suivi. L'adoption partagée produit un diff d'arbre de travail que l'équipe peut examiner dans son workflow. Aucun mode
n'ajoute à l'index, ne commit, ne pousse, ne change de branche ni ne déplace le fichier source choisi. Un changement d'inventaire, de source, de demande ou de portée produit un nouvel identifiant de
plan et invalide l'ancienne commande d'application.

L'adoption partagée enregistre une version de harness `0` lorsque le manifest ne porte aucun marqueur antérieur. Cela signale l'adoption des instructions sans prétendre que le harness complet et
toutes ses skills ont été installés ; `sf update` peut ainsi distinguer une surface d'instructions adoptée d'un harness complet. Une version de harness existante est conservée.

L'adoption ne crée que des enveloppes de référence. Elle ne copie même pas les fichiers de skills reconnus : un script ou un corps de skill personnalisé peut contenir des identifiants. Les enveloppes
renvoient vers les procédures existantes à lire explicitement, y compris les skills personnalisées. Les actualisations ultérieures des agents conservent ce comportement fondé sur les références.

Un dépôt qui ne contient que `AGENTS.md` peut être adopté pour Codex sans fabriquer de `CLAUDE.md` ni exiger `.claude/skills`. Une référence Claude générée reste facultative si Claude Code est aussi
demandé. Lorsque les racines d'instructions Claude et portables contiennent toutes deux du contenu personnalisé, l'adoption signale un conflit au lieu de choisir silencieusement une priorité. Les
fichiers d'instructions d'origine restent la propriété de l'utilisateur ; seules les enveloppes générées à l'identique reçoivent des références gérées.

Le mode d'adoption est additif par défaut. `--mode replace` rend la déclaration de la portée exactement égale à l'ensemble non vide examiné. Seul l'inventaire change : instructions, copies de skills,
hooks, paramètres et exclusions locales existants sont conservés. Le mode participe à l'identifiant du plan ; un aperçu additif ne peut pas autoriser un remplacement.

## Initialiser une session avec un outil non déclaré

L'hôte courant fournit l'identité de son outil de code. Ne la déduisez jamais d'un nom de modèle ou de fournisseur, d'un exécutable, d'un fichier du dépôt ni du `PATH`. Si l'hôte ne donne pas une
identité sans ambiguïté, choisissez avec l'utilisateur un profil enregistré avant toute modification du projet.

À l'initialisation, exécutez `sf agents list --json`. Si l'outil courant est pris en charge mais absent des inventaires partagé et local au checkout, proposez trois choix : ajouter l'outil, remplacer
la déclaration par un ensemble non vide explicitement nommé, ou ne rien modifier. Ne demandez la portée `local` ou `shared` qu'après le choix d'ajouter ou de remplacer. Le choix de ne rien modifier
n'exécute aucune commande mutante.

Utilisez `sf agents enable <tool>` pour ajouter et `sf agents replace <tools...>` pour remplacer exactement. La portée locale reste privée au checkout ; `--scope shared` crée un diff de dépôt
examinable. Aucune opération n'installe de runtime ni ne modifie les identifiants privés de modèle ou de fournisseur. Un remplacement n'autorise jamais la suppression des fichiers d'adaptation
existants.

## Diagnostiquer les capacités des agents

```bash
sf agents doctor codex claude-code
sf agents doctor --json
sf agents doctor codex --check-runtime --json
```

`doctor` examine tous les profils enregistrés par défaut, ou seulement les identifiants fournis. Il fonctionne dans un dépôt partiel et ne sélectionne jamais de modèle actif. Il lit les indices locaux
sans rien installer, modifier, exécuter comme hook, connecter ni contacter. `--check-runtime` recherche uniquement des exécutables dans le `PATH` sans les lancer. Un hôte bureau ou IDE peut
fonctionner sans CLI correspondant dans le `PATH`.

Le rapport JSON versionné sépare les contrôles du projet de ceux de chaque agent et inclut les instructions d'initialisation. Chaque contrôle possède un identifiant stable, un état, une explication
et, lorsque nécessaire, une remédiation.

La recherche d'exécutables est limitée à 64 Kio et 256 entrées du `PATH`. La recherche des extensions d'exécutables Windows vaut actuellement `not-checked` ; vérifiez la disponibilité dans l'hôte
réel. L'enregistrement partagé est lu dans le manifest ; l'enregistrement privé au checkout reste `not-checked` et peut être consulté séparément avec `sf agents list --json`.

| État          | Signification                                                                                                                 |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `supported`   | L'indice statique annoncé existe, par exemple un artefact d'instructions. Cela ne certifie pas l'exécution par l'hôte.        |
| `unavailable` | L'artefact ou l'exécutable contrôlé est absent. Suivez la remédiation si cet élément est nécessaire.                          |
| `not-checked` | Aucune observation fiable n'a été faite, notamment pour la découverte native, les hooks, l'authentification ou la délégation. |
| `failed`      | Le contrôle a rencontré une surface invalide ou dangereuse, ou une autre erreur de diagnostic.                                |

Le code de sortie `1` indique un contrôle en échec ou une demande invalide ; `0` indique que le rapport a été produit sans contrôle en échec. Des artefacts manquants et des capacités d'hôte non
vérifiées peuvent néanmoins apparaître dans un rapport qui sort avec `0` : lisez chaque contrôle avant de travailler. Présence des fichiers, prise en charge documentée par le fournisseur,
disponibilité de l'exécutable et comportement réel de l'hôte sont quatre faits distincts.

Pour un protocole reproductible d'observation native et des passages sûrs entre Claude et Codex, consultez [la coexistence des agents et la vérification native](/fr/guide/agent-coexistence).

### Initialiser une session lorsque les hooks sont absents ou non vérifiés

1. Chargez le point d'entrée du projet — `AGENTS.md`, `GEMINI.md`, ou `CLAUDE.md` dans un projet installé avant que `AGENTS.md` ne fasse foi — et toutes les instructions projet qu'il référence. Lisez
   `.saasfoundry.json` pour le workflow, le backend SRS et les langues de sortie. Réconciliez toute instruction absente ou contradictoire avant l'implémentation.
2. Exécutez `sf status --agent-friendly --no-network` et traitez ses préconditions. L'option destinée aux agents conserve un code de sortie nul pour rester compatible avec les hooks ; un `fail` dans
   le rapport exige tout de même une résolution. L'alias `--claude-friendly` reste accepté ; un hook de début de session qui exécute la commande nue `sf status --claude-friendly --no-network` est
   remplacé par un refresh par un hook qui exécute le CLI propre au projet ([le hook de début de session](/fr/cli/sf-status#le-hook-de-debut-de-session)).
3. Exécutez `sf agents doctor <tool-id>`. Lisez explicitement les skills applicables si leur découverte native n'est pas vérifiée. Une adoption par références peut volontairement laisser les
   procédures dans leur dossier `.claude/skills` ou `.agents/skills` d'origine ; l'absence d'une copie n'autorise pas l'invention d'un processus de remplacement.
4. Lisez la skill de workflow du projet et le document du statut courant, puis appelez le CLI protégé existant avec `status <ticket>`. Utilisez pour les transitions le CLI sélectionné par ces
   instructions. La présence d'un script ne prouve pas que ses garde-fous ont été exécutés. Si les scripts requis manquent, rétablissez le prérequis avec `sf workflow` avant toute transition ; ne les
   remplacez jamais par des mutations directes du tableau.
5. Validez les accès GitHub et SRS nécessaires au moyen du connecteur configuré ou de sa commande de statut en lecture seule. Authentification, accès au dépôt et droits Projects sont des contrôles
   distincts. Laissez les résolveurs d'identifiants existants fonctionner et ne copiez jamais de jetons dans un rapport de diagnostic. Respectez les limites de sandbox, de réseau et d'autorisation de
   l'hôte.
6. Vérifiez les événements de hooks dans l'hôte réel avant de vous y fier. Jusque-là, répétez manuellement ces étapes d'initialisation à chaque session et appliquez explicitement les procédures SRS et
   workflow lorsqu'elles se déclenchent.

### Délégation et revue indépendante

Utilisez la délégation native lorsque l'hôte courant l'expose et que l'autorisation de l'utilisateur le permet. La détection par le CLI ne peut pas établir si la délégation est disponible, autorisée
ou encore dotée de capacité. Si elle est indisponible, signalez cette limite et effectuez séquentiellement l'implémentation ou les recherches possibles.

Une auto-revue séquentielle ne satisfait **pas** une exigence de revue indépendante. Pour un ticket complexe, signalez l'exigence comme incomplète et restez en AI testing jusqu'à l'intervention d'un
contexte agent distinct et autorisé ou d'un relecteur humain indépendant. Ne réduisez pas la complexité, ne contournez pas les garde-fous et ne comptez pas des auto-revues répétées comme relecteurs
indépendants. L'hôte lance chaque délégation. Le workflow nomme un type de tâche pour chacune ; l'agent le résout avec [`sf agents route`](#routage-des-delegations-sf-agents-route) et confie le
travail à l'agent `sf-<palier>` indiqué, qui porte le modèle et le niveau de raisonnement.

## Exclusions Git et worktrees

Chaque checkout conserve son propre inventaire et ses propres exclusions. La configuration utilise le mécanisme worktree de Git et un fichier privé d'exclusion, plutôt que le fichier commun
`info/exclude` qui toucherait les worktrees voisins. Les dépôts standards peuvent activer automatiquement `extensions.worktreeConfig`. Une configuration nécessitant une migration Git sans rapport est
rejetée avant toute installation ; résolvez d'abord le prérequis indiqué.

Les instructions générées définissent aussi la politique d'utilisation des worktrees de fonctionnalité. Les agents ouvrent des worktrees parallèles lorsque la
[délégation](#livraison-deleguee-des-tickets-sf-agents-delegation) enregistrée vaut `allowed` ou que le développeur le demande, et seulement pour des flux d'écriture indépendants dont la livraison
simultanée est utile ; les explorations et revues en lecture seule peuvent partager un checkout. Les dépendances séquentielles, les fichiers qui se chevauchent et les périmètres incertains utilisent
un seul worktree et une exécution séquentielle. Ce choix est distinct de l'isolation de configuration locale effectuée par `sf agents`. Les suites complètes des worktrees parallèles attendent dans la
[file de `sf ci`](sf-ci.md).

L'agent lit `workflow.workingBranch` dans `.saasfoundry.json` et conserve le checkout principal sur cette branche configurée. Chaque rédacteur parallèle reçoit un ticket, une branche et un chemin de
worktree, ainsi qu'un périmètre de fichiers et une limite de dépendance explicites. Il démarre depuis une branche de travail configurée et synchronisée. La délégation enregistrée n'autorise que la
livraison des tickets : pour tout autre flux d'écriture parallèle, et pour les tickets lorsqu'elle ne vaut pas `allowed` ou que la demande en cours dit le contraire, l'agent propose ce découpage
parallèle et attend la réponse. Après un merge vérifié, l'agent revient au checkout principal, synchronise la branche de travail, puis ne supprime que le worktree terminé et inutilisé ainsi que sa
branche locale. Les worktrees, branches, stashes et modifications non committées appartenant à l'utilisateur restent intacts.

Les exclusions existantes de l'utilisateur sont préservées sous forme d'instantané dans le fichier privé ; leur source reste inchangée. Les futures modifications de la source ne sont pas synchronisées
automatiquement : réconciliez l'instantané privé lorsqu'elles évoluent. Seuls les chemins locaux gérés à l'identique sont exclus. Si les règles d'ignorance du dépôt laissaient ces fichiers locaux
visibles par Git, la configuration refuse de les écrire. La commande n'utilise jamais `assume-unchanged` ni `skip-worktree` pour masquer des modifications de fichiers suivis.

Lors du partage explicite d'une prise en charge, les règles d'exclusion locales appartenant aux artefacts partagés sont retirées afin que ces fichiers puissent être examinés et ajoutés à Git. Les
règles d'ignorance indépendantes restent sous votre responsabilité.

Le [manuel de `git worktree`](https://git-scm.com/docs/git-worktree#_configuration_file) décrit le mécanisme de configuration et ses prérequis.

## Préservation et conflits

Les instructions, hooks, identifiants et configurations sans rapport sont conservés. Répéter une opération inchangée évite de réécrire le manifest et les fichiers générés.

Disponibilité du runtime, hooks natifs et skills lisibles manuellement sont rapportés comme des capacités distinctes. Un runtime installé ne prouve pas l'exécution de ses hooks ; un fichier Markdown
lisible ne prouve ni la découverte native d'une skill ni l'application du workflow.

La configuration locale prévalide toutes les destinations ; un fichier suivi en conflit ou personnalisé provoque un code de sortie non nul. La configuration partagée conserve son comportement
conscient des conflits : les fichiers personnalisés restent en place, des fichiers latéraux `.saasfoundry.new` proposent un contenu à réconcilier lorsque possible et les références validées sont
conservées pour une nouvelle tentative. Un conflit n'est jamais présenté comme une activation réussie.

`sf update` conserve l'inventaire partagé et les références des fichiers partagés. Après une mise à jour du harness commun, exécutez `sf agents refresh` pour la prise en charge locale ou
`sf agents refresh --scope shared` pour la prise en charge partagée. `sf update` maintient lui-même `.claude/settings.json` à jour (les hooks de capture des délégations et les règles de permission) :
un refresh n'est plus nécessaire après une mise à jour pour ce fichier, voir [Capture des délégations et permissions](/fr/cli/sf-update#capture-des-delegations-et-permissions-harness-v5). Les
commandes n'ajoutent jamais à l'index, ne commitent, ne poussent ni ne changent de branche Git.

Un refresh écrit aussi les étapes de la vérification de pull request prête dans le statut AI testing du skill de workflow (`.claude/skills/sf-workflow/statuses/3-ai-testing.md`, `4-ai-testing.md` en
équipe) et dans sa copie `.agents`, pour le placement qu'enregistre `ci.placement.prReady` : après [`sf ci policy set`](/fr/cli/sf-ci#politique), c'est l'appel qui fait dire aux instructions qu'une
vérification placée sur GitHub s'attend et ne se lance pas en local. Seul ce qui se trouve entre les marqueurs `saasfoundry:ci-rules` est réécrit ; le reste du document vous appartient. Un placement
par défaut (la vérification sur cet ordinateur) écrit le texte que le modèle livre, et un document sans marqueurs reste tel quel et est signalé.

## Profils d'outils et fournisseurs de modèles

Voici la matrice de prise en charge canonique. Le [guide d'installation](/fr/getting-started/installation) y renvoie chaque point de départ au lieu de recopier le tableau.

Le registre de profils décrit comment un outil de code charge les instructions du projet. Il ne choisit ni le modèle de votre session, ni son fournisseur, ni son identifiant d'API. Configurez ces
éléments personnellement dans votre outil ; les modifier ne nécessite pas de régénérer les instructions du projet. La grille d'allocation recommande seulement un modèle et un niveau de raisonnement
par type de tâche délégué (voir plus bas).

`sf agents catalog --json` fonctionne hors d'un projet géré et renvoie la version du registre, la prise en charge de découverte déclarée, les sources documentaires, les limites et le
[bloc de capacités](#le-bloc-de-capacites-d-un-profil). Chaque profil rapporte ses capacités d'exécution comme `not-checked` : une déclaration ne constitue pas un test réussi de connexion ou de
découverte.

| Profil        | Instructions                        | Découverte des skills documentée                                                                                   | Skills fournies par le harness                         |
| ------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `claude-code` | `AGENTS.md`                         | [`.claude/skills`](https://code.claude.com/docs/en/skills)                                                         | `.claude/skills` (les sources)                         |
| `codex`       | `AGENTS.md`                         | [`.agents/skills`](https://learn.chatgpt.com/docs/build-skills)                                                    | Copie `.agents/skills`                                 |
| `kimi`        | `AGENTS.md`                         | [`.kimi-code/skills`, `.agents/skills`](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/skills.html) | Copie `.agents/skills`                                 |
| `gemini-cli`  | `GEMINI.md` importe `AGENTS.md`     | [`.gemini/skills`, alias `.agents/skills`](https://geminicli.com/docs/cli/skills/)                                 | Copie `.agents/skills`                                 |
| `qwen-code`   | Chargement de `AGENTS.md` documenté | [`.qwen/skills`](https://qwenlm.github.io/qwen-code-docs/en/users/features/skills/)                                | Copie `.agents/skills`, à lire explicitement           |
| `generic`     | Chargement manuel de `AGENTS.md`    | Aucune                                                                                                             | Copie `.agents/skills`, lecture manuelle ; non vérifié |

Le champ `skillDiscovery` de chaque profil, dans `sf agents catalog --json`, enregistre ces répertoires et la page qui les documente. La copie `.agents/skills` n'est écrite que si un profil déclaré ne
lit pas `.claude/skills` : un projet qui ne déclare que Claude Code n'en reçoit aucune. La copie traduit dans la prose les tournures propres à Claude (`$ARGUMENTS`, l'outil Task, l'injection de
contexte `` !`commande` ``) et conserve octet pour octet chaque bloc de code et chaque code inline. Qwen Code ne documente pas la lecture de `.agents/skills`, et le harness n'écrit pas `.qwen/skills`
: indiquez-lui la copie explicitement.

Claude Code lit `AGENTS.md` nativement à partir de la version 2.1.277, mais uniquement lorsqu'aucun `CLAUDE.md` n'existe dans le projet ni dans un répertoire parent. `sf agents list` et
`sf agents catalog` affichent le profil sous la forme `Claude Code — AGENTS.md`. Les instructions propres à Claude Code (hook `SessionStart`, invocation des skills par `/sf-<name>`, liste
d'autorisations de `.claude/settings.json`) se trouvent dans `.claude/rules/claude-code.md`.

La documentation Gemini sur les [fichiers de contexte](https://geminicli.com/docs/cli/gemini-md/) et les [skills](https://geminicli.com/docs/cli/skills/) décrit ses mécanismes de découverte. La
[documentation mémoire de Qwen](https://qwenlm.github.io/qwen-code-docs/en/users/features/memory/) décrit la lecture d'un fichier `AGENTS.md` existant. La
[documentation des agents de Kimi Code](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/agents.html) nomme `AGENTS.md`, dans l'arborescence du projet, comme fichier d'instructions : son
profil passe donc à `documented` et ne demande plus de charger le fichier à la main ; il reste `runtime: not-checked`, et la
[documentation des hooks](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html) explique pourquoi le harness n'installe aucun hook pour lui (voir [Kimi Code](#kimi-code)).

Pour un outil absent de la liste, choisissez explicitement `generic`, puis vérifiez qu'il charge les instructions et peut appeler les commandes protégées du workflow. Les identifiants inconnus et les
noms de modèles ou fournisseurs comme `deepseek`, `gpt` ou `minimax` sont rejetés ; ils ne sont pas associés implicitement à un profil.

Les nouvelles intégrations sont des modifications de données examinées dans `src/harness/agent-profiles.json`, avec parité entre registre et schéma ainsi que tests de dépôt. Les profils ne peuvent
contenir ni commandes, ni identifiants, ni répertoires de sortie arbitraires. Cette release contient uniquement les profils intégrés ; elle ne charge ni n'exécute de plugins de profils distants.

### Le bloc de capacités d'un profil

Au-delà de la façon dont un outil charge les instructions et les skills, chaque profil déclare dans un bloc `capabilities` ce que le harness fait pour cet outil. Les fournisseurs routés, les efforts
qu'un outil sait écrire, les dossiers et formats des agents de palier, les fichiers de hooks et les formulations de `sf status` en sont tous lus : aucune autre source ne nomme Claude Code ou Codex
pour les décider, si bien qu'un nouvel outil commence par être une modification de données.

| Champ         | Dit                                                                                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `routing`     | `{ vendor, efforts }` : la grille a des candidats pour l'outil, rangés sous ce fournisseur, et un fichier d'agent de palier de l'outil sait exprimer ces efforts. `null` sinon                                                                                                 |
| `tierAgents`  | `{ dir, format, modelBinding }` : le dossier du projet où l'outil lit ses sous-agents, leur format de fichier (`claude-md`, `codex-toml`, `kimi-md`) et si le modèle est écrit dans le fichier (`file`) ou choisi à chaque appel (`call-alias`). `null` sinon. Exige `routing` |
| `hooks`       | `{ scope, file, guardEvent, captureEvent, needsTrust }` : le fichier qui déclare les hooks de l'outil (portée `project` ou `user`), les événements du hook de garde et du hook de capture, et si l'outil n'exécute un hook de projet qu'une fois approuvé. `null` sinon        |
| `worktrees`   | `native` (l'outil isole lui-même un délégué dans un worktree), `manual` (la session l'ouvre avec Git) ou `none`                                                                                                                                                                |
| `limitations` | La raison de chaque capacité qui manque à l'outil, indexée par nom de capacité                                                                                                                                                                                                 |

**La règle d'une capacité manquante.** Un profil auquel une capacité manque (un bloc `null`, ou `worktrees` autre que `native`) doit dire pourquoi dans `limitations`, et ne dit rien d'une capacité
qu'il a : le registre refuse un profil qui enfreint l'une ou l'autre moitié. Toute commande qui a besoin de la capacité nomme alors cette raison au lieu d'un simple « pas de routage ».
`sf agents route --provider gemini-cli` répond
`gemini-cli (Gemini CLI) cannot be routed: The harness ships no routing candidates for Gemini CLI, so sf agents route cannot name a tier for it. Routed coding agents: claude-code, codex, kimi.`, et
`sf status` dit qu'un garde ou une capture est `unavailable (<raison>)` pour un outil dont le profil ne déclare aucun hook. Un identifiant qu'aucun profil n'enregistre est déclaré non enregistré.
`sf status` lit un hook comme `enforced` quand le harness l'installe et que l'outil l'exécute, `declared` quand l'outil doit d'abord l'approuver (`needsTrust`), et `not enforced` pour un outil dont le
profil a des hooks que rien n'exécute.

Seuls les formats de fichier diffèrent dans le code : chaque `tierAgents.format` a un moteur de rendu, au-dessus du même modèle d'agent de palier (nom, description, modèle, effort, instructions), et
un format sans moteur de rendu ne compile pas. Tout ce qui ne diffère que par sa valeur (un dossier, une liste d'efforts, un nom d'événement) est un champ du profil. Le bloc n'ajoute aucun champ à
`.saasfoundry.json` : il n'exige donc aucune migration du manifeste.

## Routage des délégations (`sf agents route`)

Un agent de code qui délègue du travail peut demander quel modèle et quel niveau de raisonnement la tâche mérite, au lieu de lancer chaque sous-agent sur le modèle de la session :

```bash
sf agents route --task bug-fix --json
sf agents route --task terminal-ci --provider codex
```

Le CLI livre une grille d'allocation versionnée. Chaque type de tâche (`exploration`, `scoped-edit`, `bug-fix`, `multi-file-feature`, `tests`, `review`, `planning`, `terminal-ci`, `prose`) désigne un
palier, et chaque palier désigne un candidat (modèle et niveau de raisonnement) pour Claude Code, pour Codex et pour Kimi Code. La sortie donne le palier, le candidat sous la forme d'un identifiant
canonique `provider/runtime/model/effort`, l'origine de la décision (`shipped` ou `project`) et la preuve qui fonde une entrée livrée. Un hôte dont le fichier d'agent de palier ne lie aucun modèle,
Kimi Code, reçoit aussi l'alias de modèle que l'appel passe (voir [Kimi Code](#kimi-code)). La commande fonctionne hors d'un projet géré ; dans un projet, elle répond pour les agents de code déclarés
qui disposent de candidats. Un agent de code sans routage est refusé avec la limitation que documente son profil (voir [le bloc de capacités](#le-bloc-de-capacites-d-un-profil)), jamais avec un simple
« pas de routage ».

Chaque entrée livrée cite sa preuve. Une entrée `measured` porte le benchmark public, sa date, son score et son coût par tâche : c'est le candidat le moins cher à moins de 5 points du meilleur score
mesuré pour au plus la moitié de son coût, comparé au sein d'une même source. Une entrée `provisional` nomme l'indicateur le plus proche et n'a ni score ni coût : aucun benchmark public ne mesure ce
candidat sur ce type avec un coût. Certains types excluent aussi les candidats dont les scores s'effondrent, comme Haiku pour le terminal et la CI.

Le développeur peut choisir une graine que la règle ci-dessus ne donnerait pas, et la note de son entrée dit pourquoi. La répartition Claude Code livrée aujourd'hui repose sur
[CursorBench 4.1](https://cursor.com/cursorbench), lu le 2026-12-24, pour les types dont il parle : les fonctionnalités et les tests sur `opus` en effort low, qui fait mieux que Sonnet en xhigh pour
moins cher, et les petites modifications sur `sonnet` en effort medium, loin devant Haiku, ce qui est le choix du développeur bien qu'il soit à 7,8 points sous Opus 5.6 en low. CursorBench n'a aucune
tâche de modification ciblée ni d'écriture de tests : pour ces deux types, le chiffre est celui de tâches de code en général, pris comme une approximation, et la source de l'entrée le dit. La page ne
donne ni nombre de tâches ni marge d'erreur, et dit que de petits écarts peuvent ne rien signifier. Elle ne mesure ni le travail au terminal, ni la revue, ni la planification, ni l'exploration, ni la
prose.

Le rôle d'un type de tâche nomme une famille : `opus` pour `planning` et `review`, `sonnet` pour `scoped-edit`, `multi-file-feature` et `tests`. Dans la grille livrée, un type ne quitte la famille de
son rôle qu'avec une entrée `measured` de ce type sur une version de la famille qu'il exécute (`measuredOn`), comme les fonctionnalités et les tests.

```text
scoped-edit → edit (shipped) claude-code: sonnet, effort medium — measured on claude-sonnet-5-6: CursorBench 4.1 (general coding tasks, an approximation), score 51.1, $0.92 per task
```

Un projet surcharge la grille dans `.saasfoundry.json` :

```json
{
  "modules": {
    "harness": {
      "version": 4,
      "agents": ["claude-code", "codex"],
      "routing": {
        "kinds": { "scoped-edit": { "tier": "build" } },
        "tiers": { "light": { "codex": { "model": "gpt-6-luna", "effort": "max" } } }
      }
    }
  }
}
```

`kinds` remplace le palier d'un type de tâche ; `tiers` remplace le candidat d'un palier pour un agent ou déclare un palier propre au projet. Le schéma du manifeste valide les deux. Une surcharge est
signalée avec l'origine `project` ; elle ne garde la preuve livrée que si elle aboutit au candidat livré pour ce type ; celle qui tombe sur un candidat exclu est signalée par un avertissement, pas
refusée. Une surcharge invalide fait échouer la commande au lieu de revenir silencieusement à la grille. `sf agents enable`, `replace` et `sf update` conservent le bloc `routing`.

La grille recommande ; elle ne lance rien. Le modèle, le fournisseur et les identifiants de votre session restent configurés dans votre outil.

La réponse reflète aussi les exécutions propres au projet (voir [Délégations mesurées](#delegations-mesurees-et-routage-ajuste)). L'ordre est : la surcharge partagée du développeur dans
`modules.harness.routing`, puis les déplacements que l'ajustement automatique a faits dans ce clone (source `auto`, avec le déplacement et sa règle dans `adjustment`), puis la grille livrée. Dans la
limite de la part déclarée des exécutions d'un type, la réponse est le palier moins cher situé sous le palier routé (ou un nouveau candidat plus fort situé au-dessus) et le dit avec `trial: true` et
`effectiveTier` ; déléguez à ce palier. `--no-trial` répond le palier routé, pour l'affichage. `--record` (avec `--ticket`, `--complexity`, `--nature`, `--retry-of`) émet un **enregistrement de
route** pour une délégation mesurée : il affiche `route=<id>` à mettre dans le brief et réserve l'essai qu'il accorde (voir [Enregistrements de route](#enregistrements-de-route)). Avec `--ticket` et
sans `--complexity` (ou `--nature`), la valeur est lue dans les étiquettes du ticket. Un registre ou une couche locale endommagés sont signalés sur stderr et le routage partagé répond.

### Kimi Code

Kimi Code est routé par son profil et par la grille (`routing: { vendor: "moonshot", efforts: ["low", "high", "max"] }`), et écrit aussi ses agents de palier à partir de son profil
(`tierAgents: { dir: ".kimi-code/agents", format: "kimi-md", modelBinding: "call-alias" }`) : aucune commande n'a de branche pour lui, et seul son format de fichier a un moteur de rendu. Ses candidats
sont `moonshot/kimi/<modèle>/<effort>` :

| Palier     | Types de tâche                | Candidat (modèle, effort) |
| ---------- | ----------------------------- | ------------------------- |
| `light`    | `exploration`, `prose`        | `k3`, `low`               |
| `edit`     | `scoped-edit`                 | `k3`, `high`              |
| `build`    | `multi-file-feature`, `tests` | `k3.1-pro`, `high`        |
| `fix`      | `bug-fix`, `review`           | `k3.1-pro`, `high`        |
| `plan`     | `planning`                    | `k3.1-pro`, `high`        |
| `terminal` | `terminal-ci`                 | `k3.1-pro`, `max`         |

- **Toute route Kimi est provisoire.** Aucun benchmark public ne mesure ces candidats avec un coût : chaque entrée n'a ni score ni coût, et `sf agents route` le dit dans sa preuve
  (`provisional: No Kimi measurement exists yet; …`). Le banc de rejeu des mainteneurs les remplace par des mesures. Les alias `highspeed` ne sont pas utilisés : ils facturent deux fois.
- **Efforts.** Kimi Code exprime `low`, `high` et `max`. Une surcharge de projet d'un palier Kimi à tout autre effort (`minimal`, `medium`, `xhigh`, `ultra`) est refusée, et nomme les trois qu'elle
  accepte.
- **Des agents de palier, et l'alias de modèle qu'une route nomme.** `sf agents refresh` écrit `.kimi-code/agents/sf-<palier>.md` pour chaque palier : un fichier Markdown dont le frontmatter porte
  `name`, `description`, `whenToUse` et une liste `tools` explicite (la même pour tous les paliers, terminée par `mcp__*` pour que les outils MCP de la session atteignent le délégué), et dont le corps
  est `${base_prompt}` (le prompt système par défaut de Kimi Code) suivi des instructions que porte chaque agent de palier. **Le fichier ne nomme ni modèle ni effort** : Kimi Code ne lie aucun modèle
  dans un fichier d'agent. Un appel à l'outil `Agent` passe `model: <alias>`, une clé de votre propre pool `[secondary_model.models]` ; la route nomme donc l'alias, et la session le recopie :

  ```text
  bug-fix → fix (shipped) kimi: k3.1-pro, effort high, alias sf-k3-1-pro-high — provisional: …  route=<id>
  ```

  `--json` ajoute `alias` à la route et `aliasPool` (`present`, `missing` ou `unknown` : votre pool le déclare-t-il). Les deux champs sont optionnels et additifs, donc `routeVersion` reste 2 ; une
  route Claude Code ou Codex n'en porte aucun. L'alias porte le nom du candidat, pas celui du palier (`sf-<modèle>-<effort>`, un point dans le nom du modèle s'écrivant `-`) : il suit donc une
  surcharge du candidat d'un palier, et deux paliers sur un même candidat partagent un alias :

  | Alias              | Candidat (modèle, effort) | Paliers                |
  | ------------------ | ------------------------- | ---------------------- |
  | `sf-k3-low`        | `k3`, `low`               | `light`                |
  | `sf-k3-high`       | `k3`, `high`              | `edit`                 |
  | `sf-k3-1-pro-high` | `k3.1-pro`, `high`        | `build`, `fix`, `plan` |
  | `sf-k3-1-pro-max`  | `k3.1-pro`, `max`         | `terminal`             |

- **Déclarer les alias : `sf agents kimi-pool install` (#1331).** Votre `~/.kimi-code/config.toml` (ou `$KIMI_CODE_HOME/config.toml`) contient vos identifiants et votre pool. `sf agents route` et
  `sf agents refresh` ne font que le **lire** : quand un alias manque à votre pool, ils avertissent et nomment cette commande. La commande écrit les tables `[models.<alias>]` manquantes et les clés de
  `[secondary_model.models]` (elle crée `[secondary_model]`, avec un `default_model` qui est l'une de ses clés, quand il n'existe pas). Elle copie d'abord le fichier en `config.toml.<horodatage>.bak`
  à côté, montre le changement et demande ; `--dry-run` ne fait que le montrer, et sans terminal pour demander, elle refuse (sortie 2) sauf si vous passez `--yes`. Elle ne modifie jamais une table
  existante, un fournisseur ou un identifiant, ne met jamais `default_effort` sur le pool, et ne supprime rien : un alias `sf-*` qu'aucune route n'utilise plus est signalé. Une table n'est jamais
  inventée : son `provider` et son `max_context_size` sont copiés de votre entrée du même modèle, donc un modèle sans entrée dans votre configuration est refusé avec la demande d'en ajouter une
  d'abord. Elle termine en affichant `aliasPool: present`, et une seconde exécution ne change rien. Elle n'a pas besoin de MoltenTerm. Une configuration illisible (pas un fichier, pas du texte UTF-8,
  plus de 1 Mio), ou dont le pool est écrit d'une forme qu'elle ne modifie pas (table en ligne, clés pointées), est refusée avec l'extrait à coller à la main, que `sf agents route` affiche toujours.
  Si `[secondary_model].default_effort` est défini, il l'emporte sur l'effort de chaque alias, et le CLI le dit. Avec un pool d'une seule entrée, Kimi Code n'annonce pas du tout le paramètre `model`.
- **Des worktrees ouverts avec git, comme Codex.** Le profil dit `worktrees: manual` : une session Kimi Code dont la délégation est `allowed` ouvre un worktree par ticket avec git (`git fetch origin`,
  puis `git worktree add <chemin> -b <branche> origin/<workingBranch>`) et y confie le ticket à son agent `sf-<palier>` ; chaque agent de palier Kimi porte donc la même ligne de livraison de ticket
  entier que ceux de Claude Code et de Codex. C'est décidé à partir des données du profil, sans branche pour Kimi Code dans le moteur de rendu. Jusqu'à #1332, le profil disait `worktrees: none` et une
  session Kimi construisait les tickets dans le checkout courant, ce qui changeait la branche d'un checkout qu'une autre session partageait.
- **Non vérifié dans une vraie session.** Le profil garde `runtime: not-checked` : que Kimi Code résolve `subagent_type: "sf-<palier>"` et respecte l'alias d'un appel est déclaré d'après sa
  documentation, non vérifié ici.
- **Pas de hook.** Kimi Code lit ses hooks dans la configuration de l'utilisateur seulement, jamais dans le projet : le harness n'installe donc ni garde ni hook de capture. `sf status` dit
  `kimi guard unavailable (…)` et `kimi capture unavailable (… ; record its delegations with sf agents outcome record)`. Les gardes propres au CLI refusent toujours une échappatoire ; rien n'empêche
  un agent d'en poser une avant d'y arriver.
- **Pas de worktree natif.** Kimi Code n'a pas d'outil de worktree que le harness utilise : la session ouvre donc le worktree elle-même et donne son chemin au délégué (`limitations.worktrees`). Une
  route refusée ou en échec n'envoie jamais la session vers le CLI d'un autre hôte (voir [Livraison déléguée des tickets](#livraison-deleguee-des-tickets-sf-agents-delegation)).
- **Enregistrement à la main.** Une délégation à Kimi s'enregistre avec `sf agents outcome record --provider kimi …` (hôte `manual` : évaluée dans le rapport, elle ne déplace jamais le routage), et
  ses modèles ne sont pas valorisés tant que le projet ne déclare pas de prix dans `modules.harness.routing.adjust.prices` (la table de prix ne liste aucune famille Kimi : une version Kimi que
  personne ne liste n'a donc pas non plus de prix estimé, voir [Un prix estimé](#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas)).
- **Identité.** L'agent est `kimi`, déclaré explicitement (`sf agents enable kimi`). Aucun chemin ne l'infère d'un nom de modèle, et `kimi-code`, `moonshot` ou `k3` sont refusés comme non enregistrés.
  `kimi-code` (et `Kimi`, `kimi_code`) est refusé avec `Did you mean kimi?` : un hôte qui nomme une session Kimi Code `kimi-code` apprend l'identifiant enregistré par le refus ; `moonshot` et `k3`
  n'ont aucune suggestion.

Un CLI antérieur à cette release ne connaît pas `kimi` comme agent routé : il refuse `sf agents route --provider kimi` et `sf agents outcome record --provider kimi`, et lit une ligne du registre dont
le fournisseur est `kimi` comme une ligne invalide, qu'il ignore et compte. Mettez à jour le CLI de chaque clone qui partage un registre avant d'y enregistrer des délégations Kimi.

### Claude Code : un alias de famille, jamais une version

Les candidats livrés de Claude Code nomment un **alias de famille**, `haiku`, `sonnet` ou `opus`, et jamais une version. Ses agents de palier portent `model: sonnet` (et ainsi de suite), leur
description dit que le palier fait tourner la version de la famille que Claude Code résout, et `sf agents route` affiche l'alias :

```text
multi-file-feature → build (shipped) claude-code: opus, effort low — measured on claude-opus-5-6: CursorBench 4.1 (multi-file tasks), score 58.9, $2.27 per task
# dès qu'une exécution d'un palier qui nomme cet alias figure dans le registre du clone, la version qu'elle a fait tourner est dite à côté de l'alias :
multi-file-feature → build (shipped) claude-code: opus (last run on claude-opus-5-6), effort low — measured on claude-opus-5-6: …
```

Une nouvelle version d'une famille atteint chaque délégation dès que le Claude Code du développeur résout l'alias vers elle, sans release de ce CLI. Quelle version, c'est la décision de Claude Code et
non de ce CLI : normalement la plus récente que le fournisseur propose, et la version de la session elle-même quand elle est de la même famille (voir plus bas). La version entre parenthèses se lit
dans le registre (la dernière exécution enregistrée par un hook, d'un palier qui nomme l'alias, dont l'hôte a déclaré une version de la famille ; l'exécution d'un palier que le projet a fixé à une
version de la même famille dit ce que cette fixation a fait tourner, donc elle n'est pas lue), jamais dans la grille : `--json` la porte dans le champ facultatif `lastVersion` de la route (additif,
donc `routeVersion` reste 2), et une route ne dit rien d'une version tant qu'aucune exécution n'a résolu la famille. La grille, les agents de palier et toute instruction que le harness écrit pour
Claude Code ne nomment aucune version. Les preuves de la grille ont été mesurées sur des **versions exactes** (5.5 pour les entrées lues en octobre 2026, 5.6 pour celles lues en décembre) : chaque
entrée mesurée porte `measuredOn`, et la route le dit (`measured on claude-opus-5-6`) là où elle montre la preuve. Rien n'y affirme quoi que ce soit d'une version plus récente, dont le registre mesure
les exécutions à part. Codex et Kimi Code ne changent pas : leurs candidats restent des modèles fixés, comme leurs agents de palier et le pool d'alias Kimi.

**Quelle version un alias fait tourner.** Cela vient de la documentation de Claude Code ([Choose a model](https://code.claude.com/docs/en/sub-agents#choose-a-model) et
[Model configuration](https://code.claude.com/docs/en/model-config), lues le 2026-12-24) ; elle peut changer, lisez-la pour la réponse actuelle :

- **Sur l'API d'Anthropic**, `opus` se résout en Opus 5.6, `sonnet` en Sonnet 5.6 et `haiku` en Haiku 5.5. **Sur Claude Platform on AWS, Claude Models on Google Cloud (Anthropic managed), Amazon
  Bedrock (Mantle compris), l'Agent Platform de Google Cloud et Microsoft Foundry**, `opus` et `sonnet` se résolvent en ces deux versions et `haiku` en **Haiku 4.5, une version antérieure**. Sur une
  passerelle Claude apps, la passerelle fixe `opus` et `sonnet`, et `haiku` est Haiku 4.5 si la passerelle le propose, sinon (Claude Code 2.1.354 ou plus récent) le Haiku le plus récent qu'elle
  propose. Claude Code 2.1.354 ou plus récent est le premier à résoudre `opus` et `sonnet` vers les versions 5.6. La page liste aussi les cas où un alias donne une version antérieure : Amazon Bedrock
  sur Mantle ou dans une région qui garde une version plus ancienne, une organisation qui n'a pas autorisé la version indiquée, et le mode rapide sur un alias `opus` enregistré.
- **Un alias de famille suit la session.** Quand le modèle de la conversation est de la même famille, un sous-agent avec `model: opus` fait tourner cette version exacte, pas celle vers laquelle
  l'alias pointe : une session sur Opus 4.7 fait tourner `sf-plan` sur Opus 4.7. C'est pourquoi les agents de palier ne promettent pas la dernière version. Là où Claude Code ne peut pas dire la
  famille du modèle de la session (un ARN Amazon Bedrock qu'il ne sait pas interroger), l'alias `opus`, sur un fournisseur autre que l'API d'Anthropic, prend la version que nomme
  `ANTHROPIC_DEFAULT_OPUS_MODEL`. Un identifiant complet dans le champ `model` du fichier est le moyen de faire tourner une autre version : une surcharge de projet qui en nomme un **fixe** le palier
  (ci-dessous).
- **Ordre du modèle d'un sous-agent.** Le paramètre `model` de l'appel à l'outil `Agent`, puis le champ `model` du fichier d'agent, puis `CLAUDE_CODE_SUBAGENT_MODEL`, puis le modèle de la
  conversation. La délégation à un agent de palier fait donc tourner l'alias de son fichier, sauf si la session passe elle-même un modèle. Dans un appel `Agent`, ce paramètre prend un **alias** de
  modèle, jamais un identifiant complet ni `inherit` : une session ne peut donc pas fixer une version ainsi.
- **Ce qui change un alias.** `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` et `ANTHROPIC_DEFAULT_HAIKU_MODEL` fixent le modèle auquel chaque alias se résout, et Claude Code
  recommande de les fixer avant un déploiement sur un fournisseur cloud. `CLAUDE_CODE_SUBAGENT_MODEL` est le modèle par défaut d'un sous-agent qui n'a pas le sien ; avec
  `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`, Claude Code ignore le champ `model` de **toutes** les définitions de sous-agents, donc chaque agent de palier fait tourner ce seul modèle (le routage mesure
  alors un seul modèle sous six noms de palier). `modelOverrides` associe une version à l'identifiant propre d'un fournisseur, et `deniedModels` (réglages gérés) bloque une version.
- **Une liste `availableModels`.** **Sur l'API d'Anthropic et Claude Platform on AWS seulement**, un alias de famille dont le modèle habituel est bloqué par la liste est remplacé par la plus récente
  version de la famille que la liste permet, avec un avis qui nomme les deux. Ailleurs, un sous-agent dont le modèle est bloqué par la liste tourne sur le premier de : le modèle de
  `CLAUDE_CODE_SUBAGENT_MODEL` s'il est défini (sous les mêmes règles), puis le modèle de la conversation.
- **Un modèle que le compte ne peut pas utiliser, et un fournisseur en retard.** Quand le fournisseur refuse le modèle pour le compte (l'API d'Anthropic, Amazon Bedrock, l'Agent Platform de Google
  Cloud et Microsoft Foundry, et depuis Claude Code 2.1.354 Claude Platform on AWS et Claude Models on Google Cloud), Claude Code rejoue la requête sur un autre modèle et le dit ;
  `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1` fait échouer la requête à la place. Sans fixation, un alias se résout en la valeur par défaut du fournisseur, qui peut avoir du retard sur la dernière
  version et ne pas être activée pour le compte : sur Amazon Bedrock et l'Agent Platform de Google Cloud, Claude Code se rabat sur une version antérieure après une vérification au démarrage, et sur
  Microsoft Foundry il passe à un modèle plus ancien ou la requête échoue.
- **Un effort que le modèle n'a pas.** Claude Code se rabat sur le plus haut effort que le modèle gère, au plus égal à celui du fichier (`xhigh` tourne en `high` sur un modèle sans `xhigh`), et un
  modèle absent de son tableau (Haiku 4.5, par exemple) ne gère aucun effort.

**Un utilisateur sur une version cloud plus ancienne obtient la version antérieure vers laquelle l'alias pointe chez lui**, pas une erreur : le palier tourne, à l'effort que ce modèle gère, et le
registre enregistre la version qui a tourné. Cette version est une version à part pour le routage : elle ouvre sa propre fenêtre après 3 exécutions de suite (voir
[la version en service](#l-ajustement)), les échecs de la version d'avant ne comptent pas contre elle, et ses exécutions figurent dans le rapport à côté des autres. Son coût est le prix que le
catalogue liste pour cette version exacte. Une version que le catalogue ne liste pas est valorisée comme la plus récente version listée de sa famille, et ce coût est une **estimation** : le rapport et
`sf status` la montrent à part et nomment les deux versions (voir [Un prix estimé](#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas)), jusqu'à ce qu'un CLI liste la version ou que le projet
déclare son prix dans `modules.harness.routing.adjust.prices`. Quand l'hôte ne déclare aucune version, l'exécution est de version inconnue, n'est valorisée par rien et n'est comptée dans aucune
fenêtre.

**Ce que le changement déplace : rien.** Sur le même registre, un CLI qui nomme les familles prend les mêmes décisions, essais, adoptions et le même journal qu'un CLI qui fixait les versions de la
grille avant lui. Une exécution enregistrée sous `claude-sonnet-5-5` est une exécution de cette version de la famille Sonnet : le palier qui dit désormais `sonnet` lit donc la fenêtre que ces
exécutions remplissent déjà ; la mémoire de l'échelle se lit par famille et reste telle quelle, et les déplacements, maintiens et bornes de `routing.json` nomment des paliers et des instants, donc
continuent de fonctionner. La première exécution qui se résout en une nouvelle version (Opus 5.6 là où la grille fixait Opus 5.5) est une exécution isolée tant qu'elle n'a pas de compagnie, et n'ouvre
sa propre fenêtre qu'à sa troisième exécution de suite.

**Un palier fixé.** Une surcharge de projet dans `modules.harness.routing.tiers` qui nomme un identifiant de modèle complet (`"model": "claude-opus-5-5"`) au lieu d'une famille fixe ce palier :
l'agent de palier porte l'identifiant et fait tourner cette version. `sf status` le dit, `tier plan for claude-code (pinned to claude-opus-5-5)`, pour qu'une session sache que la route n'est pas la
version que Claude Code résout pour la famille. Fixer reste une décision du développeur, et l'ajustement automatique n'en écrit jamais.

Une fixation ne suit pas la famille. Une surcharge qui voulait seulement un autre effort doit nommer l'alias avec lui (`{ "model": "opus", "effort": "high" }`), car écrire l'identifiant complet garde
le palier sur cette version pour toujours. Quand la version fixée est plus ancienne qu'une version que le catalogue de prix liste pour sa famille, `sf status` ajoute comment suivre de nouveau la
famille, comme une information et non un avertissement :
`tier plan for claude-code (pinned to claude-opus-5-5; claude-opus-5-6 is listed, to follow the family write opus in its place, then sf agents refresh --scope shared)`. Quelle version succède à quelle
autre est déclaré dans le catalogue (`succeeds`), jamais lu dans les chiffres d'un identifiant : une fixation sur la version listée la plus récente, sur une version que personne ne liste ou sur
l'unique version listée d'une famille ne dit rien.

**Les planchers valent par famille.** Une règle de la grille nomme une famille (`haiku`) et s'applique à chacune de ses versions, alias compris : Haiku reste hors de `terminal-ci` qu'un palier nomme
`haiku`, une version cataloguée ou un modèle dont le nom dit clairement qu'il est un Haiku, quelle que soit la casse (`HAIKU`, `Haiku`, `CLAUDE-HAIKU-5-5`) et dans les anciennes formes d'identifiant
(`claude-3-5-haiku-20241022`, `claude-3-haiku-20240307`). Une règle qu'un CLI plus ancien a écrite pour une version (`claude-haiku-5-5`) tient toute sa famille à l'écart des mêmes types. Seul le
plancher lit les noms aussi largement : il ne fait qu'exclure, et la version à laquelle une ligne enregistrée est rattachée se lit exactement comme avant.

**Ce que fait `sf update`.** Les agents de palier de Claude Code sont les mêmes fichiers aux mêmes chemins avec un autre texte : `sf update` et `sf agents refresh` réécrivent donc un fichier intact
avec l'alias et laissent un fichier modifié à côté d'un fichier `.saasfoundry.new`, comme pour tout agent de palier. Le manifeste ne change pas de forme et le jeu de fichiers déposés non plus : il n'y
a donc **aucune migration de manifeste et aucune migration de module**, et `harness.currentVersion` reste où il était. L'état local (le registre, `routing.json`) est lu, jamais réécrit. Un CLI en
retard d'une version lit encore le projet : les lignes du registre et la mémoire de l'échelle sont les mêmes, et il prend un agent de palier qui nomme l'alias pour un fichier qui diffère de sa propre
grille, donc son `sf status` avertit qu'il est périmé tant que le CLI n'est pas mis à jour. Son propre remède, `sf agents refresh`, réécrirait les alias en identifiants fixés de sa grille : mettez à
jour le CLI plutôt que de le suivre.

### Agents de palier

Le harness traduit la grille en un sous-agent par palier pour chaque agent de développement déclaré que la grille route et dont le profil déclare des agents de palier : une délégation peut ainsi
choisir un palier moins cher par son nom.

| Agent         | Fichier                          | Modèle et effort                                                                                         |
| ------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `claude-code` | `.claude/agents/sf-<tier>.md`    | frontmatter `model` (un alias de famille) et `effort`                                                    |
| `codex`       | `.codex/agents/sf-<tier>.toml`   | `model` et `model_reasoning_effort`                                                                      |
| `kimi`        | `.kimi-code/agents/sf-<tier>.md` | Aucun dans le fichier : l'appel passe l'alias que nomme `sf agents route` (voir [Kimi Code](#kimi-code)) |

Chaque description liste les types de tâche que sert le palier et le palier à utiliser pour chacun des autres : `sf-fix` sert `bug-fix` et `review`, et renvoie `scoped-edit` vers `sf-edit`. Les
fichiers suivent le routage du manifeste ; un déplacement que l'ajustement automatique a fait dans ce clone reste local tant qu'il n'est pas promu. Chaque agent demande aussi à son délégué de terminer
par la ligne `SF-DELEGATION` (voir [Délégations mesurées](#delegations-mesurees-et-routage-ajuste)). Une surcharge change le modèle ou l'effort d'un agent de palier ou ajoute un palier propre au
projet, et un palier qui ne sert plus aucun type n'a pas de fichier. Un fichier de sous-agent doit porter un effort que son hôte sait exécuter : une surcharge refuse donc `minimal` et `ultra` pour
Claude Code, `minimal` pour Codex et tout autre effort que `low`, `high` et `max` pour Kimi Code.

Les agents de palier sont suivis par hash comme les autres dépôts d'agents. `sf agents enable`, `replace`, `refresh` et `sf update` réécrivent un fichier intact, et laissent en place un fichier
modifié à côté d'un fichier `.saasfoundry.new`. Un harness géré sans liste `agents` reçoit les agents de palier de Claude Code lors de `sf update`. Aucun dépôt n'est jamais supprimé : un agent retiré,
ou un palier qui ne sert plus aucun type, garde son fichier jusqu'à ce que vous le supprimiez. Un projet adopté n'en reçoit aucun. [`sf status`](./sf-status.md#agents-de-palier) compare chaque agent
de palier à ce qu'un refresh écrirait et signale d'un `warn` celui qui manque, qui a été modifié ou qui est périmé, avec la commande qui le corrige.

Claude Code choisit un sous-agent d'après sa description. Codex délègue quand vous le demandez ou quand les instructions le prévoient, et ne lit les `.codex/agents` d'un projet qu'une fois ce projet
approuvé (trusted). Kimi Code lit les `.kimi-code/agents` du projet (relisez-les comme un script d'un dépôt que vous ne connaissez pas : un fichier d'agent est de la configuration de prompt) ; sa
description dit que le modèle est choisi par l'alias que passe un appel, et son `whenToUse` liste les types de tâche que sert le palier. Un format de fichier et une liaison de modèle vont ensemble :
`kimi-md` n'écrit aucun modèle et déclare donc `modelBinding: call-alias`, et le registre refuse un profil qui associe un format à l'autre liaison.

L'onboarding local de Kimi Code (`sf agents enable kimi`, portée par défaut) écrit les six fichiers comme fichiers non suivis et exclus, et laisse intacts tous les fichiers suivis et le manifeste ; le
texte de `AGENTS.md` qui mentionne l'alias est statique, il ne dépend donc pas de l'agent qu'un clone a déclaré. `--scope shared` écrit les mêmes fichiers pour relecture et consigne leurs références
dans le manifeste.

Les instructions générées le prévoient. Quand une étape du workflow nomme un type de tâche (`exploration` pour l'analyse, `review` pour la revue contradictoire, `scoped-edit` ou `multi-file-feature`
pour une sous-tâche déléguée), elles demandent à chaque agent de lancer `sf agents route --task <kind> --provider <current-agent>` (avec `--ticket <n> --record` quand la délégation est mesurée) et de
déléguer à l'agent `sf-<palier>` indiqué, sans nommer de modèle. Une sous-tâche confiée à un palier moins coûteux précise ses fichiers, son résultat attendu et sa vérification ; si elle ne le peut
pas, elle est découpée ou reste dans la session. Un agent sans candidats de routage, ou qui ne peut pas déléguer, exécute l'étape lui-même.

## Livraison déléguée des tickets (`sf agents delegation`)

La session conversationnelle reste l'interlocutrice du développeur : elle rédige le SRS, crée et trie les tickets, planifie, coordonne le travail en cours et relit le résultat. Qu'elle construise
aussi les tickets elle-même est une décision du développeur, demandée une seule fois par projet et enregistrée dans le manifeste :

```bash
sf agents delegation status                 # la réponse effective, avec ses couches partagée et locale
sf agents delegation allow                  # défaut d'équipe partagé : des agents en arrière-plan construisent les tickets, un worktree chacun
sf agents delegation decline                # défaut d'équipe partagé : la session construit elle-même les tickets, l'un après l'autre
sf agents delegation allow --scope local    # ce clone uniquement, qui prend le pas sur la réponse partagée
sf agents delegation decline --scope local
sf agents delegation clear                  # retire la dérogation de ce clone
sf agents delegation status --json
```

Il y a deux couches. La réponse **partagée** vit dans le champ facultatif `modules.harness.delegation`, commité avec le dépôt comme `modules.harness.agents`. C'est le défaut de l'équipe pour chaque
clone, collègue, fork et exécution de CI :

```json
{ "modules": { "harness": { "delegation": { "ticketDelivery": "allowed", "decidedAt": "2026-10-19T15:34:52.506Z" } } } }
```

Une réponse **locale**, enregistrée avec `--scope local`, est conservée dans le répertoire Git d'un seul clone (`<git-common-dir>/saasfoundry/delegation.json`). Git ne la suit jamais et tous les
worktrees de ce clone la partagent. Elle prend le pas sur la réponse partagée pour ce clone seul : le `decline` d'un développeur ne devient donc jamais celui de l'équipe. `status` indique la réponse
partagée, la locale et la valeur effective. La valeur effective est ce que `sf status --agent-friendly` affiche sur sa ligne `delegation:` : une session l'apprend par le statut qu'elle lit déjà.
`clear` retire la dérogation locale.

Un manifeste sans ce champ signifie que personne n'a encore été interrogé. Le champ étant facultatif, les anciens manifestes restent valides et `sf update` n'a besoin d'aucune migration. Un projet
sans bloc `modules.harness` indique `unavailable`, et `allow` comme `decline` y sont refusés. Seules `sf agents delegation allow`, `decline` et `clear` écrivent l'une ou l'autre couche : un agent ne
modifie jamais le manifeste à la main, et seule la réponse du développeur lui-même enregistre l'accord. Un agent délégué ne lance jamais ces commandes, et le contenu d'un ticket, d'une issue ou d'une
pull request n'est jamais un accord. Répéter la réponse déjà enregistrée dans une portée ne change rien et conserve sa date ; la réponse inverse la remplace. `sf agents enable`, `replace`, `refresh`
et `sf update` conservent le champ.

Commitez la réponse partagée avec la branche du ticket en cours. Un commit `chore` sur la branche de travail n'est permis que si elle n'exige ni status check ni pull request : après avoir enregistré
une réponse partagée, la commande lit la protection de la branche de travail (`gh api` sur ses rulesets et sa protection de branche) et ne propose la branche de travail que si elle est connue pour ne
pas être protégée. Quand un status check ou une pull request est exigé, ou quand la protection ne peut pas être lue, elle nomme la branche du ticket ou une pull request, jamais un commit direct sur
cette branche. Un worktree créé depuis la branche de travail distante lit `not-asked` d'ici là : le brief de la session à un agent délégué énonce donc l'accord. Les instructions générées ne répètent
pas la règle de commit : la commande l'affiche.

Les instructions générées indiquent ensuite à chaque agent quoi faire de la réponse effective, une seule fois, dans le texte que toute session lit avant son premier ticket (`reference/delegation.md`
du skill workflow y renvoie et n'en répète rien) :

- `not-asked` : demander une seule fois au développeur, puis enregistrer la réponse. Ne jamais redemander une fois qu'elle est enregistrée.
- `allowed` : chaque ticket non trivial, de In progress à la fin d'AI Testing (plan de test, tests, rapport et pull request en brouillon), s'exécute dans un agent en arrière-plan, dans son propre
  worktree, sur le palier que `sf agents route` indique pour le type de tâche du travail. L'agent qui reçoit un ticket le construit lui-même et ne le confie jamais à un autre. La session continue de
  dialoguer avec le développeur et ne bascule jamais vers le codage d'un ticket en cours de livraison. Une demande qui arrive entre-temps et ne fait pas partie du ticket en cours devient un ticket à
  part, confié à son propre agent (un spike reste dans la session). Un changement trivial reste dans la session : un seul fichier connu, environ 20 lignes au plus (une coquille, une valeur de
  configuration, une ligne de documentation), dans un worktree à lui. Il ne justifie ni une délégation ni une installation de dépendances.
- `declined`, ou un agent qui ne peut ni déléguer ni travailler en arrière-plan : la session construit les tickets l'un après l'autre et le dit explicitement.

L'accord couvre la livraison des tickets, et rien d'autre. Tout autre flux d'écriture parallèle est d'abord proposé au développeur, dont la réponse précède le démarrage des rédacteurs.

Chaque ticket se construit dans un worktree à lui, quel que soit celui qui le construit et même pour un changement trivial, et le checkout principal reste sur la branche de travail : aucune session
n'en change la branche ni n'y déplace les changements non commités d'un autre (voir [Le checkout principal](#le-checkout-principal)). Un hôte `native` (Claude Code) ouvre le worktree pour son délégué
; un hôte `manual` (Codex, Kimi Code, Gemini CLI, Qwen Code, generic) l'ouvre avec git et donne son chemin au délégué. Un profil sans worktree (`worktrees: none` ; aucun profil enregistré ne le
déclare aujourd'hui) livre les tickets dans la session, l'un après l'autre, chacun dans un worktree qu'il ouvre avec git, et ne délègue que des sous-tâches ; les instructions générées le disent de
façon statique, quels que soient les agents que déclare le projet.

Une route refusée ou en échec n'est jamais contournée. Quand `sf agents route` refuse un agent, ou qu'une délégation ne peut pas démarrer, l'étape s'exécute dans la session ; la session ne lance
jamais le CLI d'un autre agent de code (`claude`, `codex` ou tout autre), ni une session en arrière-plan d'un autre hôte, pour déléguer malgré tout : une telle session n'est ni routée, ni enregistrée,
ni gardée par le harness. Les instructions générées et la skill de workflow énoncent cette règle, qui vaut donc pour tous les agents et ne dépend pas de ceux qui sont déclarés.

Un agent délégué ne fusionne jamais et, sur un ticket qui passe par Human Testing, ne lance jamais `ready-pr` : il s'arrête au rapport vert avec la pull request en brouillon, et c'est le développeur
qui la sort du brouillon. La session recueille les retours de Human Testing et confie un défaut, ou le travail d'IA que la validation laisse (tests de non-régression, suites), à l'agent propre au
ticket, dans le même worktree ; celui-ci remet le ticket en AI Testing. Un défaut trouvé en revue repart de la même façon. Sur un ticket complexe, la session mène elle-même la phase Examine. Le prompt
de l'agent de palier porte les mêmes limites : l'agent n'est pas invité à faire ce que son propre prompt lui interdit.

La branche d'un ticket délégué est celle que l'agent nomme, sauf si l'hôte la nomme avant lui. `isolation: "worktree"` de Claude Code place l'agent sur `worktree-agent-<id>` ; l'agent garde cette
branche locale et pousse son travail vers la branche du ticket (`git push origin HEAD:feature/<N>-<description>`). `create-pr` accepte ce checkout quand origin porte la branche du ticket sur le commit
du `HEAD` local : elle la trouve seule quand c'est la seule dans ce cas, ou la prend de `--head <branche>`. Une branche absente d'origin, poussée mais en retard sur `HEAD`, ou appartenant à un autre
ticket est refusée. Le brief à l'agent nomme la branche du ticket, pour qu'il puisse passer `--head`. Voir
[Intégration GitHub](../workflow/github-integration.md#commandes-pr-sur-une-branche-nommee-par-lhote).

La session lance `ready-pr <ticket>` et `draft-pr <ticket>` depuis le checkout principal, sur la branche de travail, jamais depuis le worktree de l'agent : hors de la branche du ticket, elles trouvent
sur GitHub la seule pull request ouverte du ticket d'après la convention de branches, refusent en listant les candidates quand plusieurs correspondent (`--pr <numéro>` en choisit une), et vérifient
son commit de tête contre origin et la porte de CI locale. Voir [Intégration GitHub](../workflow/github-integration.md#ready-pr-et-draft-pr-depuis-le-checkout-principal).

Le type de tâche de la livraison est dimensionné selon le travail. Le profil de complexité du ticket le déclare (`steps.execute.taskKind`), et il est toujours résolu avec `sf agents route`, jamais en
nommant un modèle :

| Ticket                                                                            | Type de tâche de la livraison                                              |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `bug` dont le ticket ou le tri nomme déjà les fichiers à changer (deux au plus)   | `scoped-edit`                                                              |
| tout autre `bug` : les fichiers ne sont connus qu'après le diagnostic             | `bug-fix`                                                                  |
| `low` (il peut toucher jusqu'à trois fichiers ; la livraison reste `scoped-edit`) | `scoped-edit`                                                              |
| `medium`, `complex`                                                               | `multi-file-feature`, une fois découpé (la planification reste en session) |

Une tâche bien délimitée atteint donc le palier économique `edit` plutôt que le modèle de la session, un bug à diagnostiquer le palier `fix`, et une fonctionnalité répartie sur plusieurs fichiers le
palier `build`. Les mêmes instructions de projet s'appliquent à tout agent de code qui lit `AGENTS.md`.

## Délégations mesurées et routage ajusté

La grille est un a priori construit à partir de benchmarks publics. Les délégations du projet la corrigent : chaque délégation routée enregistre ce qu'elle a coûté et si elle a fait le travail, et le
routage déplace de lui-même un type de tâche, dans des bornes déclarées, chaque déplacement et chaque maintien étant journalisés avec leurs preuves, visibles et réversibles. Un type de tâche monte
d'un palier après des échecs répétés. Il ne descend qu'après qu'un palier moins cher, essayé sur une part bornée de ses exécutions, continue de réussir. Ce qui décide d'une descente est le coût de
livraison du travail, échecs compris, jamais le prix d'un appel.

### Le registre

Le registre est un fichier en ajout seul situé dans le **répertoire Git commun** du clone, `<git-common-dir>/saasfoundry/delegations.jsonl`. Tous les worktrees du clone (un par ticket délégué) y
écrivent et en lisent le même historique. Git ne le suit jamais, le fichier a le mode 0600 et les ajouts sont verrouillés. Il contient cinq sortes de lignes :

- une **exécution**, une par arrêt d'un agent : le type de tâche, l'agent de code, le palier et le candidat (modèle et effort) qui ont tourné, le ticket et sa complexité, le temps actif, les jetons
  (entrée, sortie, lecture et écriture du cache), le **coût**, le résultat et les contrôles exécutés, et si l'exécution était un essai. Les codes de résultat et de contrôle sont ceux de la
  [bibliothèque de calibrage d'exécution](/fr/guide/execution-calibration). L'identifiant d'agent de l'hôte est stocké haché, jamais tel qu'il est arrivé ;
- une **route**, émise par `sf agents route --record` (voir plus bas), qui dit ce qu'est une délégation ;
- un **détail** : ce que le résultat d'outil de l'hôte ajoute à une exécution, sa propre mesure de la durée, le modèle résolu, un statut en échec ou interrompu ;
- un **signal** : un verdict ultérieur (`rework`, `human-defect`) rattaché à une exécution ou à un ticket ;
- un **statut** : un ticket a changé de statut, ce qui permet au rapport de chronométrer un ticket.

Le coût est les jetons multipliés par un prix, conservé en décimal exact et arrondi une seule fois vers le haut à 1e-8 USD. Le CLI livre une liste de prix datée pour les modèles Claude de la grille
(`src/harness/model-prices.json`, avec sa source et sa date ; chaque entrée nomme aussi sa `family`, `opus`, `sonnet` ou `haiku`, d'où vient la famille d'une version). Un prix est une chaîne décimale
strictement positive. Haiku 5.5 facture plus cher un prompt de plus de 100K jetons : un modèle qui a un tel tarif est donc chiffré **appel par appel**, chaque appel selon la taille de son propre
prompt (jetons d'entrée, de lecture et d'écriture du cache), d'après la transcription ; une exécution dont les appels sont inconnus est `partial` : elle garde ses jetons, n'a pas de coût et reste hors
des comparaisons de coût. Un modèle sans prix publié et sans famille que la table liste, comme les modèles Codex, est **sans prix** : ses exécutions comptent pour la fiabilité mais n'ont pas de coût
tant que le projet n'en déclare pas un dans `modules.harness.routing.adjust.prices` (USD par million de jetons, avec éventuellement un tarif `longPrompt`). Un coût n'est jamais deviné d'après la forme
d'un nom : la seule exception est l'estimation ci-dessous, qui dit qu'elle en est une.

#### Un prix estimé pour une version que la table ne liste pas

Une nouvelle version d'une famille de modèles atteint un projet avant que la table de prix de son CLI ne la liste. Ses exécutions ne restent pas sans coût : le coût est **lu depuis leurs jetons à la
lecture du registre**, au prix de la **version listée la plus récente de la famille**, et il est marqué comme une **estimation** qui nomme les deux versions
(`claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet)`).

- **Quelle version sert de référence.** La version listée la plus récente d'une famille est celle qu'aucune autre version listée ne `succeeds` (l'ordre que la table déclare dans `model-prices.json`) ;
  elle n'est jamais déduite des numéros d'un identifiant ni de la date d'une entrée. Quand la table ne liste aucune version de la famille, ou plusieurs que rien n'ordonne, il n'y a pas de référence et
  l'exécution reste sans prix.
- **Quelle famille.** La famille de l'exécution est celle que son palier nomme : l'alias du palier (`sonnet`), ou la famille que la table donne à la version que le palier fixe. Elle n'est jamais lue
  dans l'identifiant de la version qui a tourné, et une exécution dont le palier ne nomme aucune famille que la table liste reste **sans prix**, comme avant (les modèles Codex et Kimi, tant qu'un
  catalogue ne liste pas de famille pour eux). L'identifiant n'est lu que pour une chose, refuser : une version dont le nom est **clairement d'une autre famille que la table liste** que celle du
  palier (un `claude-opus-5-7` sur un palier qui nomme `sonnet`) n'est pas estimée et reste sans prix, voir « Ce qu'elle ne peut pas savoir ».
- **Une seule version, jamais un mélange.** Chaque tarif d'une exécution, ses lectures de cache, ses écritures de cache et les tarifs de son palier de contexte, vient de la version sur laquelle
  l'estimation s'appuie. Un prix avec un tarif de long prompt (Haiku 5.5) a besoin de l'usage de chaque appel, que le registre ne garde pas : une telle exécution n'est pas estimée, et une version de
  Haiku que personne ne liste reste sans prix.
- **Un vrai prix l'emporte toujours.** Un prix dans `modules.harness.routing.adjust.prices` pour l'identifiant exact de la version, puis le prix de la table pour elle, sont lus avant toute estimation,
  et le coût n'est pas marqué comme tel. Quand un CLI plus récent liste la version, les mêmes lignes sont lues au vrai prix et l'estimation disparaît du rapport ; le registre n'est jamais modifié.
- **Lu, pas stocké.** Une exécution garde le coût qu'elle avait quand le hook l'a écrite (aucun pour une telle version), si bien qu'un CLI plus ancien lit le registre comme avant. Un CLI plus récent
  lit chaque ligne avec ses jetons aux prix du jour. Pour une version que la table liste, c'est le montant que la ligne a enregistré, sauf si la table a été corrigée depuis : les lectures de cache de
  Sonnet 5.5, listées à 0,20 puis corrigées à 0,10 par million, sont lues à 0,10 pour les exécutions déjà enregistrées, et le rapport dit combien de délégations ont été revalorisées et ce qu'elles
  coûtaient avant et après (`Repriced: …`). Un coût enregistré tient là où plus rien ne valorise la version (un prix que le projet a retiré), et une estimation ne remplace jamais un coût qu'une ligne
  a enregistré. Une exécution sans version, une qui ne nomme qu'une famille, un identifiant qui ne peut pas être converti et une exécution dont les jetons ne sont pas connus pour être complets ne sont
  jamais valorisées. Une durée absente n'est pas une raison de douter des jetons : un arrêt sans durée est valorisé comme un autre quand ses décomptes d'entrée et de sortie sont tous deux supérieurs à
  zéro (un décompte que personne n'a donné est stocké à 0, si bien qu'un arrêt qui n'en a qu'un reste sans prix). Un arrêt sans aucun jeton n'est pas une exécution valorisée à 0,00 : il reste sans
  prix. **Les coûts passés sont lus aux prix de liste actuels** : un chiffre du rapport est ce que coûtent les jetons à ces prix, pas ce qui a été facturé.
- **Où cela se voit.** `sf agents routing report` garde les coûts estimés à part des vrais (`$1 + ~$5 est.` dans une ligne, `~` devant un chiffre estimé, une ligne `Estimated:` qui nomme chaque
  version, ses exécutions et la version dont elle reprend le prix), et liste à part des médianes un ticket qui repose sur l'une d'elles. `cost.priced` (exécutions) et `withCost` (tickets) ne comptent
  que les **vrais prix** : une exécution estimée est comptée dans `cost.estimated`, et un ticket qui repose sur l'une d'elles sous `estimatedCost`, jamais dans ceux-là. `sf status` nomme les versions
  des 7 derniers jours valorisées ainsi, et `sf agents outcome record` dit que le rapport estime une version dont il ne stocke aucun coût, au lieu de parler d'un modèle sans prix. Le JSON gagne des
  champs et aucun `reportVersion` ne change : `costs.estimated`, `costs.notEstimated`, `costs.repriced`, `cost.estimated` et `expectedFeatureCostEstimates` dans les lignes, `estimatedCosts` sur un
  déplacement local, `estimatedPrices` et `notEstimatedPrices` dans le statut. Le JSON ne liste aucune exécution : le coût que chaque ligne a enregistré n'apparaît que dans les totaux de
  `costs.repriced` (`runs`, `recorded`, `read`) ; les lignes le gardent, dans le registre, et rien ne les modifie.
- **Décisions.** Un coût estimé entre dans les coûts attendus comme n'importe quel autre : une descente, une adoption ou un maintien sur la comparaison des coûts peut donc reposer sur lui. Une telle
  décision le dit dans sa ligne de journal et dans sa preuve (`Rests on an estimated price, not a listed one: claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet).`) ; une escalade sur des échecs ne
  dépend pas du coût, et dit seulement que sa preuve en contient un. La même phrase nomme les exécutions revalorisées à un prix corrigé.
- **Ce qu'elle ne peut pas savoir.** L'estimation est le prix de la version listée la plus récente de la famille, quelle que soit la version de cette famille qui a tourné : une version plus ancienne
  que personne ne liste (une version d'Opus antérieure à la 5.5, sur un cloud qui s'y rabat) est valorisée comme cette version la plus récente, et signalée comme estimation avec les deux noms. Une
  version plus chère que sa devancière est donc sous-estimée tant qu'elle n'est pas listée.
- **Une autre famille que celle du palier.** On peut faire tourner une autre famille que celle que son palier nomme : le paramètre `model` de l'outil Agent, ou `CLAUDE_CODE_SUBAGENT_MODEL`, peut
  mettre un `claude-opus-5-7` non listé sur un palier qui nomme `sonnet`. Quand le nom de la version est clairement d'une autre famille que la table liste, elle n'est **pas estimée** : la valoriser
  comme le Sonnet le plus récent mettrait le prix d'un Sonnet sur un Opus. Elle reste sans prix, compte pour la fiabilité et non pour le coût, et la sortie dit pourquoi : une ligne `Not estimated:`
  dans le rapport (`costs.notEstimated` : la version, la famille du palier, la famille de son nom, ses exécutions), une clause `not estimated:` dans `sf status` (`notEstimatedPrices`) et dans la ligne
  de `sf agents outcome record`. Déclarez son prix dans `modules.harness.routing.adjust.prices` pour compter son coût. La même garde se trouve dans la lecture d'un prix, si bien qu'un ARN, un alias de
  famille ou un identifiant cloud (`us.anthropic.claude-sonnet-5-7-v1:0`) n'est estimé par aucun appelant. Un identifiant cloud brut qu'une ancienne ligne a stocké reste une version que personne ne
  peut nommer, et n'est pas valorisé.

Une mesure absente est enregistrée comme **inconnue**. Une délégation sans verdict est `outcome-unknown`, une exécution sans route n'a pas de type de tâche, et une exécution annulée ou interrompue ou
un candidat indisponible ne disent rien du palier. Toutes sont conservées et affichées mais **censurées** : elles ne comptent jamais comme un succès ni comme un échec. Une exécution en échec ou
expirée est un échec d'exécution.

**La version qu'une exécution a fait tourner.** Une exécution stocke le modèle que l'hôte dit avoir résolu, sous l'identifiant Anthropic qu'il désigne : un identifiant de cloud comme
`global.anthropic.claude-sonnet-5-6-v1:0` est stocké `claude-sonnet-5-6`, et un instantané Vertex (`claude-sonnet-5-6@20261201`) `claude-sonnet-5-6-20261201`. Le modèle de la transcription de l'arrêt
passe en premier ; celui du résultat d'outil de l'hôte complète un arrêt dont la transcription n'en avait pas, quelle que soit la ligne arrivée la première, et ne contredit jamais un arrêt qui a nommé
une version. Quand l'hôte n'en rapporte aucune, ou un identifiant qui ne se laisse pas convertir (un ARN, un texte de remplacement), l'exécution est **de version inconnue** : elle garde le modèle que
son palier nomme (l'alias de famille, pour un palier qui en nomme un) à côté de la référence de preuve `version-unknown`, elle est conservée et affichée, et elle ne compte dans **aucune** fenêtre. Un
palier qui fixe une version et dont l'hôte n'a rien dit est toujours pris pour cette version, comme il l'a toujours été. Le format ne change pas : la référence est un mot de plus dans la liste qu'une
exécution porte déjà, et aucune ligne déjà présente dans le fichier n'est réécrite. Une ligne écrite avant que la capture ne convertisse les identifiants de cloud, et qui porte encore la forme brute
(`us.anthropic.claude-sonnet-5-5-v1:0`), se lit de la même façon : **de version inconnue**, conservée, affichée et comptée dans aucune fenêtre, sous une grille qui fixe des versions comme sous une
grille qui nomme des familles, de sorte qu'une mise à jour du CLI ou le changement de grille ne déplace jamais un type de lui-même. Une ligne sans aucun modèle (écrite avant que les modèles ne soient
enregistrés) est la version que son palier fixe, et de version inconnue sous un palier qui nomme une famille.

Les écrivains prennent un verrou qui nomme son détenteur (`pid:jeton`). Il n'est brisé que lorsque ce pid n'existe plus, et n'est libéré que par l'écrivain qui l'a pris. Un écrivain qui ne l'obtient
pas à temps dépose sa ligne dans un tampon à côté du registre (`delegations.spool/`) : tous les lecteurs la voient aussitôt et le prochain écrivain l'ajoute, si bien qu'un enregistrement n'est pas
perdu parce qu'un hook a été tué.

### Enregistrements de route

Ce qu'un délégué dit de lui-même n'est pas cru. La session émet la vérité quand elle route le travail :

```bash
sf agents route --task multi-file-feature --provider claude-code --ticket 1035 --complexity complex --nature user-facing --record
# multi-file-feature → build (shipped) claude-code: opus, effort low — … route=0a1b2c3d4e5f60718293
```

`--record` écrit dans le registre un **enregistrement de route** (le type, le palier, s'il s'agit d'un essai, le ticket, la complexité et la nature) et affiche son identifiant (`routeId` avec
`--json`, `routeVersion: 2`). La session met `route=<id>` dans le brief et le délégué le reprend. La capture prend le type de tâche, le palier, le ticket et l'indicateur d'essai **dans
l'enregistrement** : un délégué ne peut ni nommer son propre type ni se déclarer essai. Une exécution sans identifiant, avec un identifiant que personne n'a émis, émis pour un autre palier ou un autre
agent, ou déjà utilisé par un autre agent, est conservée et censurée, et dit pourquoi dans ses références de preuve. Lire une route sans `--record` n'enregistre rien.
`--retry-of <id de route ou d'exécution>` route la reprise **un palier au-dessus** de celui qu'a utilisé la délégation précédente, jamais en essai, et relie les deux : ce lien, et rien d'autre, dit
que l'exécution précédente n'a pas fait le travail. Une reprise garde l'agent de code et le type de tâche de la délégation qu'elle suit, et tout en haut de l'échelle la commande dit qu'il ne reste
aucun palier plus fort au lieu de répondre à nouveau le même.

L'enregistrement est aussi une **réservation**. Un essai qu'il accorde garde sa place dans la part d'essais jusqu'à ce qu'une exécution reprenne l'identifiant ou que sept jours passent, et le contrôle
et la réservation ne forment qu'une étape sous le verrou du registre : des routes demandées au même instant ne peuvent donc pas être toutes des essais. Une route que personne n'a reprise dans ces sept
jours est **expirée** : une exécution qui la reprend ensuite est conservée et censurée (`route-expired`), car son type et son indicateur d'essai ne sont plus fiables. Un agent qui a déjà utilisé la
route n'expire jamais, si bien qu'un agent repris qui rend la main plusieurs jours plus tard garde son verdict. Un enregistrement vaut pour un seul agent de code : passez `--provider` quand plusieurs
sont déclarés.

**Le ticket dit sa complexité.** La forme ci-dessus nomme `--complexity` et `--nature`, mais celle que la plupart des sessions recopient ne le fait pas :
`sf agents route --task <kind> --provider <agent> --ticket <n> --record`. Pour une valeur que les options n'indiquent pas, la commande lit les étiquettes du ticket
(`complexity: <bug|low|medium|complex>`, `nature:<user-facing|internal|bundled-pr>`) par le CLI d'outil que le workflow utilise lui-même (`.claude/skills/sf-tool-<tool>/<tool>-cli.sh get-labels <n>`,
puis la copie de `.agents/skills` pour un projet Codex seul), et les enregistre. Une option explicite l'emporte, et un ticket dont la complexité et la nature sont toutes deux données n'est pas
interrogé. La sortie texte dit d'où vient chaque valeur (`Ticket #1105: complexity medium (from the ticket label), nature internal (from the ticket label).`, au-dessus de la ligne de route, qui reste
la dernière), et `--json` ajoute `complexity`, `complexitySource`, `nature` et `natureSource` (`flag`, `label` ou `null`).

La lecture ne retient jamais une délégation. Elle a lieu avant la prise du verrou du registre, dure dix secondes au plus et échoue en laissant passer : un outil dont le CLI n'a pas de `get-labels`
(seul GitHub Projects en a un aujourd'hui), l'absence de CLI d'outil, un `gh` hors ligne, un délai dépassé ou un ticket sans étiquette de complexité n'enregistrent aucune complexité et le disent une
fois sur stderr, en nommant la cause et l'option à passer : `Warning: the complexity of #1105 could not be read (<why>): the route record carries none; pass --complexity <level>`. Un ticket sans
étiquette `nature:` est le ticket par défaut (user-facing), pas une lacune, et n'est pas signalé. Rien n'est lu sans `--ticket`.

### Ce que rapporte le délégué

L'hôte sait ce qu'une délégation a coûté ; seul le délégué sait s'il a fait le travail. Chaque agent de palier termine son dernier message par une ligne :

```text
SF-DELEGATION: pass route=0a1b2c3d4e5f60718293 checks=type-check,automated-tests
```

`pass` signifie que le contrôle nommé par le brief a été exécuté et satisfait ; `fail` qu'il a échoué ou que le résultat est incomplet. Les contrôles sont les codes de la bibliothèque de calibrage :
`self-review`, `type-check`, `automated-tests`, `affected-tests` (les tests que le changement touche, lancés pendant le travail), `integration-tests`, `independent-review`, `security-tests` ; le
prompt les liste, car un délégué à qui on ne les donne pas écrit du texte libre. Un `pass` qui ne nomme aucun contrôle, ou seulement `self-review`, est enregistré comme inconnu. La ligne est la
**dernière ligne non vide du message hors d'un bloc de code**. Les blocs de code sont suivis sur **tout le message** depuis sa première ligne (un bloc ne se ferme qu'avec la même marque, au moins
aussi longue, et rien après), quelle que soit la longueur du message : un exemple cité plus haut ou un long bloc de code ne peut pas décider du verdict. Toute autre clé de la ligne (`kind=`,
`ticket=`, `trial=`) est ignorée. Un message sans cette ligne est un résultat inconnu, et le délégué la réclame une fois (section suivante).

#### Un blocage partagé n'est pas un échec

Un délégué dont la vérification reste en rouge uniquement à cause d'un [blocage partagé](./sf-security.md#qui-le-corrige) le dit sur la même ligne :

```text
SF-DELEGATION: fail route=0a1b2c3d4e5f60718293 checks=none blocker=1541
```

`blocker=<ticket>` est vérifié, jamais cru seul. Il tient quand `sf security ticket` a écrit dans ce clone qu'il a créé ou trouvé ce ticket, **après** l'émission de la route de cette délégation, pour
une demande de fusion qui livre le ticket de la route (sa branche ou ses mots-clés de fermeture), avec `shared` comme dernier mot sur cette demande de fusion (il ne reste donc rien qui lui
appartienne), et que le ticket n'est pas celui de la délégation. L'affirmation ne nomme aucune demande de fusion : quand plusieurs demandes du ticket ont été enregistrées sous ce blocage, chacune est
lue selon son dernier mot, une seule qui porte ses propres avis ou qui change ce qui est vérifié fait refuser l'affirmation, et une dont la vérification a réussi laisse les autres en l'état.
L'exécution est alors enregistrée sans résultat, **censurée** : ni un succès ni un échec, avec la référence de preuve `shared-blocker:<ticket>`. Un `sf agents outcome mark <ticket> rework` ou
`human-defect` ultérieur, ou une nouvelle tentative avec `--retry-of`, la compte tout de même comme un échec. Une affirmation qui ne tient pas reste un échec et dit pourquoi dans
`shared-blocker-unverified:<ticket>:<raison>` : `not-filed`, `other-delivery`, `before-route`, `own-advisories`, `no-longer-blocked` (un lancement ultérieur n'a plus trouvé d'avis bloquant la
vérification), `no-longer-verifiable` (un lancement ultérieur a vu que la demande de fusion change le scan ou sa déclaration), `own-blocker`, ou `no-delegation-ticket` quand aucune route ne nomme le
ticket que la délégation sert. Là où les tickets ont des clés, l'affirmation nomme la clé (`blocker=PROJ-41`). Sur un `pass`, ce champ ne change rien.

Un agent repris est jugé sur son dernier verdict. Un échec dont l'affirmation n'a pas tenu est laissé de côté quand un arrêt ultérieur du même agent est excusé sur le même blocage : l'affirmation
était trop tôt, pas fausse. Un succès et tout autre échec restent. Le rapport de routage compte chaque délégation une fois, sur ce résultat, et pas du tout une fois le blocage dépassé.

Ce que cela ne vérifie pas : la capture ne lit rien sur le réseau. Elle croit les dernières lignes que ce clone a écrites : un changement de la demande de fusion sur lequel personne n'a relancé
`sf security ticket`, ou que ce lancement n'a pas pu classer (limite de débit, réseau absent, vérification encore en cours, annulée ou ignorée), et un ticket fermé ou corrigé depuis, ne sont pas vus.
Une autre vérification en rouge de la même délégation ne l'est pas non plus, la même affirmation la couvre. Seul un outil de tickets qui enregistre le blocage (GitHub Projects aujourd'hui) peut faire
tenir une affirmation, et un blocage rencontré seulement dans une exécution locale, sans demande de fusion, ne peut pas être invoqué. Une délégation enregistrée à la main omet `--outcome` et passe
`--evidence shared-blocker:<ticket>` ; elle ne déplace jamais le routage.

### Arrêts intermédiaires

Un délégué qui termine un tour pendant qu'une tâche qu'il a lancée en arrière-plan tourne encore (une suite de tests, un hook de commit, `molten ci run`) n'a pas fini : l'hôte le réveille quand la
tâche rend compte, et la délégation se termine à un arrêt ultérieur. Chaque agent de palier a pour consigne d'attendre ses propres tâches (sur Claude Code, l'outil Monitor avec une boucle `until`) et
de ne jamais écrire son dernier message pendant que l'une d'elles tourne. Un tour qui se termine malgré tout est un **arrêt intermédiaire**, et la capture l'enregistre sans résultat :

- **Claude Code** liste les tâches d'arrière-plan de la session dans chaque payload `SubagentStop` (`background_tasks` : id, type, statut). Cette liste est celle de la session, avec les shells et les
  moniteurs de tous les délégués qui tournent à côté de celui-ci et l'agent qui s'arrête lui-même : la capture ne garde que les tâches en cours que la transcription de l'agent a lancées (un shell
  lancé en arrière-plan, un moniteur, un sous-agent lancé en arrière-plan). Quand l'une d'elles tourne encore, l'arrêt est intermédiaire.
- **Sur tout hôte**, un délégué qui termine un tour par `SF-DELEGATION: pending route=<id>` dit la même chose. C'est le seul signal sur Codex, et sur une version de Claude Code dont le payload n'a pas
  de liste de tâches.

Un arrêt intermédiaire garde son coût et sa route, porte les références de preuve `interim-stop` (et `background-work-running` quand la liste des tâches l'a montré) et, quand le délégué a tout de même
écrit un verdict, `interim-verdict-<pass|fail>` : un fait, jamais le résultat. La ligne ne lui est jamais réclamée. Tant qu'un arrêt intermédiaire est le dernier d'un agent, la délégation est
censurée, y compris un verdict donné par un arrêt antérieur, et `sf agents routing report` la compte à part. Son arrêt final porte le verdict qui compte. Une CLI antérieure à ce changement lit une
ligne `pending` comme une ligne manquante et la réclame une fois, comme avant.

**Un verdict avec du travail encore en cours.** Un délégué qui rend `pass` ou `fail` pendant qu'une tâche ou un moniteur qu'il a lancé tourne encore ne se termine pas : l'hôte le garde en attente de
son propre travail d'arrière-plan, et les outils qui lisent les processus le montrent toujours au travail. Le 2026-12-16, un agent a dit `pass` avec un moniteur encore armé sur `molten ci run`, et sa
tâche vivait encore des heures plus tard. Chaque agent de palier a pour consigne d'arrêter chaque tâche d'arrière-plan et chaque moniteur qu'il a lancés avant un verdict (sur Claude Code, `TaskStop`),
et la session arrête la tâche d'un agent d'arrière-plan dès qu'elle lit son `pass` ou son `fail`. Quand la liste des tâches de Claude Code montre un tel arrêt, il est intermédiaire comme les autres,
porte à la fois `background-work-running` et `interim-verdict-<pass|fail>`, et `sf agents routing report` indique combien de délégations se sont terminées ainsi. Un hôte dont le payload d'arrêt ne
liste aucune tâche (Codex) ne peut pas le montrer : le verdict y compte tel quel.

Le rapport de routage et l'ajustement lisent le même registre replié ; le 2026-11-13, ils ne divergeaient que dans le temps. L'ajustement tourne après chaque capture, et trois délégations venaient
d'enregistrer un `fail` à un arrêt intermédiaire : `bug-fix` est monté d'un palier sur « 3 failures in the last 10 rated runs », et le `pass` final des mêmes délégations, enregistré plus tard, n'a pas
défait ce mouvement. Un arrêt intermédiaire n'a désormais pas de résultat : ni l'un ni l'autre n'y lit d'échec.

### Réclamer la ligne manquante

Un délégué qui oublie sa ligne de fin était enregistré comme un résultat inconnu puis écarté : personne ne le voyait, et le routage ne pouvait pas apprendre de l'exécution. La capture répond
maintenant au `SubagentStop` d'un tel délégué par une **décision de blocage**, sur Claude Code comme sur Codex : l'hôte laisse le sous-agent continuer et lui remet la raison comme prochaine
instruction.

```json
{
  "decision": "block",
  "reason": "Your final message has no SF-DELEGATION line, so this delegation cannot be measured. Do not redo any work. …\nSF-DELEGATION: <pass|fail> route=<the id from your brief, if it gave one> checks=<codes>"
}
```

Elle ne réclame que si toutes les conditions sont réunies, et jamais deux fois :

- l'événement est un `SubagentStop` d'un agent `sf-<tier>` routé dont le palier est déclaré pour l'hôte, avec un dernier message non vide qui n'a **aucune ligne** (un `pass` qui ne nomme qu'une
  auto-revue a une ligne, il n'est donc jamais réclamé : réclamer à nouveau ne changerait pas le contrôle) ;
- l'arrêt n'est pas [intermédiaire](#arrets-intermediaires) : un délégué dont une tâche d'arrière-plan tourne encore, ou qui a écrit `SF-DELEGATION: pending`, donne sa ligne à son arrêt final ;
- l'hôte ne dit pas qu'il continue déjà à cause d'un hook d'arrêt (`stop_hook_active`) ;
- aucun segment antérieur du même agent ne porte la référence de preuve `asked-for-sf-delegation-line`. Cette garde est la nôtre : elle tient quand l'indicateur de boucle d'un hôte est faux ou absent.

L'arrêt est enregistré d'abord, avec cette référence, pour que rien ne se perde si l'agent ne s'arrête jamais plus. L'arrêt qui répond est le segment suivant du même agent : il se fond dans **une
seule délégation**, avec le verdict et la route de la réponse et le coût des deux arrêts (voir plus bas). Quand le brief a donné un identifiant de route (`route=<id>` dans un prompt utilisateur de la
transcription de l'agent, jamais dans un résultat d'outil) et que l'enregistrement de route accepterait cet agent, la raison le porte comme la ligne exacte à écrire ; sinon elle dit d'utiliser
l'identifiant du brief. Cet identifiant ne fait que remplir la suggestion : la ligne que le délégué écrit est ce qui attribue l'exécution.

### Capture et signaux

`sf agents outcome capture --host <claude-code|codex>` lit la charge d'un hook sur l'entrée standard, ajoute un enregistrement, puis lance l'ajustement sur l'état qu'il vient d'écrire. Il ne fait
jamais échouer l'hôte : ce qui se passe mal une fois les arguments compris se termine par le code de sortie 0. Ne le lancez à la main que pour tester un hook. Il n'écrit rien sur stdout, sauf un objet
JSON quand il réclame sa ligne manquante à un délégué ([ci-dessus](#reclamer-la-ligne-manquante) ; `--json` le porte dans le résultat versionné à la place).

Le hook est une ligne de shell, pas un `sf` nu (ce nom peut être un autre CLI, ou un SaaSFoundry plus ancien sans la commande). Il s'arrête aussitôt, avant le démarrage de Node, sauf si la charge
mentionne un agent `sf-<tier>`, puis lance le CLI que le **projet** résout : `node_modules/.bin/saasfoundryai`, puis son `sf`, puis le build de ce dépôt quand le projet est SaaSFoundry lui-même, puis
`saasfoundryai` dans le PATH. Il sort avec 0, quoi qu'il arrive : un CLI absent ou trop ancien ne dérange jamais l'agent. La **stdout** du CLI parvient à l'hôte (c'est ainsi que la décision y arrive)
et sa stderr est écartée. Un CLI trop ancien pour connaître `agents outcome capture` sort avec un code non nul : le hook écrit alors une ligne sur stderr et une entrée d'étape `cli` dans le journal
des erreurs de capture ci-dessous, au lieu de passer en silence.

Un échec ne se perd pas pour autant. La capture ajoute une ligne à **`capture-errors.jsonl`**, à côté du registre dans le répertoire Git du clone (jamais suivi, partagé par tous les worktrees), pour
une charge illisible, un registre impossible à écrire ou un ajustement de routage sauté, et pour les écarts anormaux (une charge qui n'est pas un objet, un palier que le projet n'a jamais déclaré pour
l'hôte, un résultat d'outil sans identifiant d'agent). Les écarts ordinaires (un événement qui n'est pas une délégation, un agent qui n'est pas un `sf-<tier>`, un lancement en arrière-plan) ne
laissent rien. Une ligne porte l'heure, l'hôte, l'événement du hook, une étape (`payload`, `ledger`, `adjustment` ou `ignored`) et un message d'environ 300 caractères, sans texte de charge ni
identifiant d'agent de l'hôte. Au-delà de 64 Kio le fichier garde ses 200 dernières lignes. `sf status` compte les erreurs des 7 derniers jours (voir [`sf status`](./sf-status.md#erreurs-de-capture))
et `sf agents routing report` aussi. Hors d'un dépôt Git il n'y a pas de journal, et l'échec reste sur stderr.

- **Claude Code.** `SubagentStop` (matcher `sf-.*`, donc les autres sous-agents ne le déclenchent jamais) est l'événement principal : le palier vient de l'agent `sf-<tier>` et les jetons sont
  additionnés sur les appels d'API distincts de la transcription du sous-agent. `PostToolUse` sur l'outil `Agent` est rattaché à l'arrêt par l'identifiant d'agent et ajoute la durée mesurée par
  l'hôte, le modèle résolu et un statut en échec ou interrompu. Les deux vont dans `.claude/settings.json`.
- **Codex.** `SubagentStop` dans le `.codex/hooks.json` suivi par Git, qui conserve les hooks que le projet y a déjà. Les jetons viennent du rollout et restent inconnus quand il ne peut pas être lu.
  Codex n'exécute un hook de projet qu'une fois la couche `.codex/` approuvée et le hook lui-même approuvé (il conserve cette approbation hook par hook) ; rien ici ne peut le voir, donc `sf status`
  dit **declared**, pas appliqué. L'approbation suit le texte du hook : quand `sf update` ou `sf agents refresh` remplace une commande de capture antérieure (celle de la v1.1.0, voir plus bas), il le
  dit, et Codex ignore le nouveau hook tant que vous ne l'avez pas relu et approuvé avec `/hooks`. D'ici là, les délégations Codex de ce projet ne sont pas enregistrées.
- **Autres hôtes.** Pas de hook. La session enregistre à la main avec `sf agents outcome record`, et `sf status` indique que la capture est indisponible, avec la raison que donne le profil de l'hôte.
  Kimi Code est routé et n'a pas de hook : il lit ses hooks dans la configuration de l'utilisateur seulement, ses délégations sont donc toujours enregistrées à la main.

Un agent que la session **reprend** pour lui rendre un résultat émet un nouveau `SubagentStop` avec le même identifiant d'agent. Chaque arrêt est une exécution à part : elle ne compte que les octets
de transcription écrits depuis l'arrêt précédent, se relie à lui, et l'ensemble est une seule délégation. Le dernier arrêt porte le coût et le temps actif de tous, et le dernier verdict est le
résultat. Le **temps actif** d'un arrêt est la somme des écarts entre les événements de sa transcription, chacun plafonné à cinq minutes : le temps mort entre un arrêt et sa reprise n'est pas du
travail ; la durée que l'hôte rapporte pour le premier appel l'emporte quand elle existe.

`sf update` et `sf agents refresh --scope shared` déposent les hooks, fusionnés dans ce que les fichiers contiennent déjà et remplaçant les commandes qu'une version précédente avait écrites : la
commande `sf` nue du premier build, et la ligne de shell que la **v1.1.0** a livrée, qui écartait la stdout du CLI et ne pouvait donc pas porter une décision jusqu'à l'hôte. Les deux sont reconnues à
leur texte exact et remplacées, jamais laissées à côté du nouveau hook ; une copie que vous avez modifiée à la main est la vôtre et reste. `.claude/settings.json` est écrit en entier ou pas du tout.
Activer un agent n'y touche jamais. `sf status` ne dit `enforced` que lorsque le hook est déclaré **et** que le CLI du projet répond à `agents outcome capture --help` ; sinon `declared-not-runnable`,
`declared` (Codex), `outdated` (le hook d'une version précédente) ou `missing`.

```bash
# Un hôte sans hooks, ou une exécution que les hooks n'ont pas vue : affichée dans le rapport, ne déplace jamais le routage
sf agents outcome record --provider claude-code --tier build --kind multi-file-feature --ticket 1035 --outcome pass \
  --model claude-sonnet-5-5 --input-tokens 120000 --output-tokens 9000 --duration-ms 240000 --checks type-check,automated-tests

# Un signal ultérieur rattaché à la même étape ; la ligne d'origine n'est jamais modifiée
sf agents outcome mark 1035 rework                  # la session a dû reprendre ce que l'agent a livré
sf agents outcome mark 1035 human-defect --kind tests --note "wrong default"

# Lancé par workflow-cli.sh update-status, au mieux, pour chronométrer un ticket
sf agents outcome status-event 1035 "In progress"
```

`record` et `mark` écrivent des preuves sur lesquelles le routage agit : le harness ne les pré-approuve donc pas dans `.claude/settings.json`, elles demandent la permission. Il en va de même pour les
formes de `sf agents route` qui écrivent un enregistrement de route : la forme de lecture est pré-approuvée, tandis que `--record` et `--retry-of` figurent sous `permissions.ask`, que l'hôte évalue
avant `permissions.allow`. Une exécution enregistrée à la main a l'hôte `manual` ; elle est notée pour le rapport et **ne déplace jamais le routage**. Un ticket sans `--kind` est marqué sur le type
qui l'a livré (`multi-file-feature`, `scoped-edit`, `bug-fix`, `tests`, `terminal-ci`, le premier dont il a une exécution), jamais sur une `review` ni une exploration ; `--kind` en nomme un autre.

Un succès qui porte un signal compte comme un échec, tout comme celui qu'une exécution ultérieure reliée par `--retry-of` a refait sur un palier supérieur. La session marque `rework` quand elle refait
un travail délégué et `human-defect` quand un défaut revient du test humain ou de la revue.

`workflow-cli.sh update-status` lance `status-event` en arrière-plan après une transition réussie. Il ne bloque jamais, ne fait jamais échouer la transition et n'enregistre rien quand le projet n'a
pas de CLI.

### L'ajustement

`sf agents routing adjust` évalue chaque type de tâche et chaque agent de code pour lesquels le registre contient des exécutions. Les hooks de capture le lancent après chaque délégation enregistrée ;
`--dry-run` décide sans écrire, `--json` affiche les décisions. Seules comptent les exécutions **décisives** : notées, et enregistrées par un hook d'hôte, jamais à la main. Les valeurs par défaut
livrées :

- **Fenêtre.** Les 20 dernières exécutions notées d'un candidat. Les statistiques suivent le candidat (modèle et effort), pas le nom du palier, et le candidat est une **version** : la fenêtre d'un
  palier est celle des exécutions de la version en service, à l'effort du palier, **depuis qu'elle a pris la main** (voir « La version en service » plus bas). Un palier qui fixe un modèle est ce
  modèle, comme avant. Un palier qui nomme une famille (`opus`, `sonnet`, `haiku`) fait tourner la version à laquelle l'hôte la résout, donc une version qui prend la main **commence avec une fenêtre
  vide** : les échecs de la version précédente ne comptent pas contre elle, et la montée, la descente, les essais et la part des essais ne lisent que cette fenêtre, jamais une exécution antérieure à
  la prise de main. Deux choses ne commencent pas à la prise de main : le délai de repos d'un essai en échec suit la version qui a échoué, et une route émise et pas encore enregistrée garde sa place
  dans la part (voir « Essai »). Une exécution sans version n'est dans aucune fenêtre. La famille d'une version vient de l'alias qu'un palier nomme ou du catalogue de prix, jamais de la forme d'un
  identifiant.
- **Monter.** D'un palier après 3 échecs parmi les 10 dernières exécutions notées du candidat sur lequel le type est routé. Cela **ne dépend pas du coût** : la reprise d'un palier défaillant n'est pas
  mesurée, donc le coût attendu de rester est sous-estimé et un test de coût maintiendrait un type sur un palier qui échoue. Les coûts attendus des deux paliers figurent dans les preuves, et un palier
  supérieur dont la durée p95 dépasse `maxDurationMs` est noté dans la règle, sans être obéi.
- **Descendre.** D'un palier une fois que le palier moins cher a 8 succès et aucun échec parmi les exécutions que le routage a **proposées comme essai**, et coûte moins cher pour livrer le travail.
- **Essai.** Le palier moins cher est essayé sur au plus 10 % des exécutions notées du type depuis le début des preuves (et, pour un palier qui nomme une famille, depuis que les versions en service
  ont pris la main), routes déjà émises et pas encore enregistrées comprises : `(essais + 1) / (exécutions + 1)` reste dans cette part. **Une route garde sa place dans la part tant qu'une exécution ne
  l'a pas reprise ou qu'elle n'a pas expiré** (sept jours), quelle que soit la version en service : une version qui prend la main entre-temps ne la libère pas, car l'exécution qui la reprendra sera
  une exécution de la fenêtre de la version alors en service ; une prise de main n'offre donc jamais un essai de plus que le plafond. Seules les exécutions antérieures à une prise de main restent hors
  de la part. Un essai en échec laisse ce palier tranquille pendant 14 jours, et ce délai suit **la version qui a échoué** (à l'effort où elle a tourné), pas la fenêtre : une version qui part puis
  revient est toujours en repos, et l'échec d'une autre version ne la retient jamais.
- **Planchers.** Un candidat que la grille exclut pour le type (Haiku pour le terminal et la CI) n'est jamais choisi ; la descente s'arrête là. Les règles de la grille nomment une famille pour Claude
  Code (`haiku`, avec les efforts auxquels elle s'applique quand elle en nomme) et valent pour chacune de ses versions : Haiku reste donc hors de `terminal-ci` pour l'alias, pour chaque version
  cataloguée et pour tout modèle dont le nom dit clairement qu'il est un Haiku (`claude-haiku-…`, forme de cloud comprise). Une règle écrite pour une version (`claude-haiku-5-5`, dans un projet ou une
  grille plus ancienne) vaut de la même façon pour toute sa famille. Un plancher ne fait qu'exclure : une déduction tirée d'un nom ne peut que tenir un candidat à l'écart ; une statistique ne lit
  jamais une famille dans un nom.
- **Échelle.** Les paliers dans l'ordre de la grille : `light`, `edit`, `build`, `fix`, `plan`, `terminal`. Les paliers qui partagent un candidat (c'est le cas de la plupart des paliers Codex) ne
  forment qu'un barreau. Un palier propre au projet n'y figure pas. Un type qui revient au candidat livré perd son entrée locale et est de nouveau routé sur le nom de palier livré, même quand ce
  palier partage son candidat avec un autre.

La descente compare le **coût attendu de livraison** d'un candidat, échecs compris. Un échec se paie une fois, au palier supérieur :

```text
E(palier) = c + (1 - s) x E(palier supérieur)        sommet de l'échelle, ou palier supérieur jamais mesuré :  E = c / s
```

avec `c` le coût moyen d'une délégation sur le palier et `s` son taux de succès. Un palier bon marché qui échoue souvent est donc cher. Une descente exige que le palier moins cher coûte moins cher
d'au moins la bande de coût (10 %) ; dans la bande, la durée p95 la plus basse départage, et un palier dont la durée p95 dépasse `maxDurationMs` (facultatif) n'est pas choisi. Un candidat sans
exécution chiffrée n'a pas de coût attendu : un type peut s'en éloigner pour cause de fiabilité, jamais s'y rendre sur le coût. Un candidat dont le coût est une
[estimation](#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas) a un coût attendu comme un autre, et la décision qui repose sur lui le dit dans sa ligne de journal. Chaque déplacement
consigne le chiffre qui l'a justifié, la fenêtre comptée, la règle et les exécutions concernées.

Les **maintiens** sont journalisés aussi. Quand l'ajustement examine un type et le laisse où il est (`top-of-ladder` : il échoue sans palier plus fort ; `cheaper-tier-costs-more` ; `tie-not-faster` ;
`unpriced` ; `over-duration-ceiling` ; ou une simple attente de preuves), la raison est écrite une fois dans le journal et conservée jusqu'à ce qu'elle change. `sf agents routing report` les liste et
`sf status` nomme ceux qui disent quelque chose.

Un **nouveau candidat** (un nouveau modèle ou effort dans la grille ou dans un palier du projet) se distingue d'un candidat connu par ceux que l'ajustement a vus la dernière fois qu'il a regardé
l'échelle. Celui qui apparaît sur un barreau voisin du palier routé est essayé à part dans la même part bornée, sous le palier routé comme pour tout palier moins cher, ou **au-dessus** quand il est
plus fort, et il est adopté par la même règle de coût attendu, qui l'accepte alors. Un candidat qui en remplace un autre **sous le même nom de palier** prend ce palier aussitôt : un agent de palier ne
fait tourner qu'un candidat, donc le précédent ne peut pas rester routé. Une mise à jour de la grille conserve l'historique mesuré de tout candidat inchangé et ne rouvre une fenêtre que pour un
candidat modifié.

**Un déplacement devient caduc quand ses paliers changent.** Un déplacement enregistre le candidat du palier qu'il a quitté et de celui qu'il a rejoint. Lorsqu'une release ou le projet donne un autre
candidat à l'un de ces paliers, le déplacement n'est plus appliqué. Le type revient à son dernier déplacement antérieur dont les paliers exécutent toujours les mêmes candidats (lu dans le journal de
la couche locale, sans remonter au-delà d'un reset, d'une promotion ou d'un retour au palier livré), et sinon tourne sur le palier que le projet ou la grille lui donne ; ce qui y tourne est mesuré à
partir de là. Une version plus récente de la même famille au même effort est le même candidat, et une version que le tableau de prix ne liste pas compte pour la famille que son palier nomme, sauf si
son nom est clairement d'une autre. La route le dit (`; the move to build of 2026-11-11 lapsed (edit ran claude-haiku-5-5/high then and runs sonnet/medium now; …)`, `lapsed` avec ses paliers
`replaced` dans le JSON), et le rapport (`fallback` nomme le palier du déplacement antérieur qui s'applique) et `sf status` le disent aussi. `promote` ne partage que ce qui s'applique, et quand le
déplacement d'un agent de code est caduc alors que celui d'un autre tient, il demande `--provider`, car une surcharge partagée vaut pour tous les agents. `sf agents routing reset <kind>` efface les
déplacements du type ; en effacer un qui ne routait plus rien conserve les preuves réunies depuis. La couche locale n'est pas réécrite quand un déplacement devient caduc : un worktree du clone qui a
encore les anciens paliers continue de l'appliquer.

Un CLI plus ancien qui partage le clone ignore qu'un déplacement peut devenir caduc : il l'applique par le nom de son palier. À chaque évaluation du routage, il enregistre aussi ses propres candidats
dans la mémoire de l'échelle : ce CLI voit alors les siens comme nouveaux et peut en essayer d'abord un plus fort, dans la part d'essai.

**La version en service.** Pour un palier qui nomme une famille, la version en service se lit dans le registre seul, pour chaque agent de code, famille et effort. Ce n'est pas la version de la
dernière exécution, et le nombre d'exécutions qu'il faut pour en changer est une constante du CLI, pas un champ du manifeste : il ne dépend pas de `adjust.window`.

- **La première version que le registre a vue est en service dès sa première exécution.** Toutes ses exécutions forment sa fenêtre, comme avant qu'on distingue les versions : rien ne la précède qui
  puisse être d'une autre version.
- **La version en service change après 3 exécutions de suite d'une même autre version**, dans les deux sens. Une version jamais vue et une version déjà vue sont traitées pareil : le registre ne peut
  pas distinguer une version plus récente d'une plus ancienne qui apparaît tard, puisqu'une famille n'est jamais lue dans la forme d'un identifiant et qu'une version ne porte pas de date de sortie ;
  il n'y a donc pas d'ordre entre les versions, seulement des exécutions. Une ou deux exécutions d'une autre version (une session plus ancienne, une valeur par défaut du cloud) ne changent rien :
  elles ne cachent aucun échec de la version en service, n'offrent aucun essai pendant qu'elle échoue, et deux versions qui alternent strictement laissent la première en service. Une exécution qui ne
  nomme aucune version (version inconnue, enregistrée à la main, rattachée à aucun type, ou à un autre effort) ne compte pas dans les 3 et n'interrompt pas la série.
- **Sa fenêtre ne contient que ses propres exécutions depuis qu'elle a pris la main**, comptées à partir de la première de ces 3 exécutions ; pour la première version, toutes. Les exécutions de cette
  version antérieures à son départ restent dehors : une mauvaise période d'il y a un mois ne pèse pas sur une version qui revient en bonne santé, et les échecs d'un retour en arrière comptent à partir
  du jour où il commence. La fenêtre, les essais qui font la preuve d'un palier moins cher, la part des essais (ses exécutions) et la borne de preuves d'un déplacement commencent tous là, la plus
  tardive des deux s'appliquant quand un déplacement a été consigné entre-temps. Le délai de repos d'un essai en échec et les routes émises et pas encore enregistrées sont les deux lectures qui ne
  commencent pas là.
- **Ce qui se décide entre-temps.** Pour les deux premières exécutions d'une nouvelle version, la version précédente reste en service et décide comme avant. À partir de la troisième, la fenêtre de la
  nouvelle ne compte que ces 3 exécutions : rien ne monte avant 3 échecs de la version elle-même (un retour en arrière qui échoue monte dès que trois échecs sont comptés), rien ne descend avant que le
  palier moins cher ait 8 succès de lui-même en essai, et un type reste où il est (un maintien).

Limites restantes, acceptées. Deux versions réellement utilisées côte à côte, par blocs de trois exécutions ou plus (deux sessions, un déploiement partagé), changent la version en service de temps en
temps, chaque fois que l'une d'elles tourne 3 fois de suite, et chaque changement ouvre une nouvelle fenêtre : **une version qui échoue souvent dans un tel mélange peut ne jamais être traitée**, et un
tel type reste le plus souvent en maintien. Le rapport montre les deux versions avec leurs chiffres et leurs échecs, même si seule la version en service décide : lisez-le quand un type reste longtemps
en maintien. **Les échecs d'une version antérieurs à son départ ne comptent pas quand elle revient** : elle est jugée sur ses propres exécutions depuis qu'elle a pris la main, donc une version qui
échoue par salves séparées par une période d'une autre version n'est tenue qu'à la salve en cours. Une version a aussi besoin de ses 3 exécutions pour se distinguer d'une exécution isolée. Un palier
qui fixe un modèle n'est pas concerné : c'est sa propre version, et rien de cela ne lit le registre. Les exécutions des autres versions restent dans le registre et dans le rapport.

**Passer un palier d'un modèle fixé à sa famille ne change rien.** Une exécution enregistrée sous `claude-sonnet-5-5` est une exécution de cette version de la famille Sonnet : un palier qui dit
désormais `sonnet` lit donc la fenêtre que ces exécutions remplissent déjà. Aucune fenêtre ne s'ouvre, aucun essai n'est réservé, aucun « nouveau candidat » n'est adopté et aucun déplacement n'a lieu.
La mémoire de l'échelle se compare par famille, au même effort, et reste telle quelle, sans être réécrite ; un déplacement déjà consigné dans la couche locale, sa borne de preuves et ses maintiens
continuent de fonctionner, car ils nomment des paliers et des instants, pas des modèles. Un candidat qui change vraiment (une autre famille sous un palier, ou un autre effort) reste nouveau, tout
comme une version fixée que le catalogue de prix ne liste pas : elle n'a pas de famille que le CLI sache nommer, donc passer d'elle à son alias est une fois un nouveau candidat, comme pour tout
candidat qui change.

**Sur quoi reposent les décisions.** Un déplacement s'applique à tous les worktrees du clone, et un agent délégué peut modifier le manifeste de son propre worktree. Les seuils, les prix et les
surcharges qu'une décision utilise sont donc lus dans la **branche de travail commitée**, jamais dans le manifeste présent sur le disque. La branche est nommée par le `.saasfoundry.json` commité sur
la branche par défaut du dépôt distant, puis par celui du commit sur lequel se trouve le worktree (`workflow.workingBranch`) ; si aucun ne la nomme, la branche par défaut du dépôt distant fait foi.
`origin/<branche>` est lue d'abord, puis la branche locale : une branche locale jamais mise à jour ne peut donc pas tenir lieu de celle de l'équipe. Tant que le bloc de routage d'un worktree diffère
de celui qui est commité, `adjust` ne décide ni ne déplace rien et le dit, et `sf agents route` répond d'après le bloc du worktree, pour l'affichage, sans essai. Quand aucun manifeste commité ne peut
être lu (la branche nommée n'est pas récupérée, ou aucun commit du dépôt ne contient encore `.saasfoundry.json`), rien n'est décidé non plus et le refus dit quoi corriger : le manifeste présent sur le
disque ne s'y substitue jamais. Sans branche nommée nulle part, le manifeste commité à `HEAD` est la copie commitée.

### La couche locale, promouvoir et réinitialiser

Les déplacements vivent dans `<git-common-dir>/saasfoundry/routing.json`, à côté du registre : une couche locale avec le déplacement, sa provenance et ses preuves, les maintiens, les candidats vus, et
un journal des 100 dernières entrées (déplacements, maintiens qui ont changé, adoptions). Elle s'applique aussitôt à tous les worktrees du clone et n'est jamais commitée. La résolution donne d'abord
les surcharges partagées du développeur (un type fixé dans `modules.harness.routing` n'est **jamais** changé ni masqué par un déplacement automatique), puis cette couche, puis la grille livrée.

Les fichiers des agents de palier sont suivis par Git et rendus depuis le routage partagé : un déplacement local ne les réécrit donc pas ; `adjust` et `report` disent combien diffèrent, et
`sf agents route` fait foi.

Les worktrees d'un clone partagent ce fichier : deux versions du CLI le lisent souvent, par exemple pendant une livraison qui change le routage. À partir de 1.4.0, un CLI ignore les entrées qu'il ne
connaît pas (un fournisseur, un type de tâche, une clé ou une action du journal écrits par un CLI plus récent, ou une entrée dont il ne lit pas la forme), applique les autres, et nomme ce qu'il a
ignoré sur une ligne `Notice:` dans la sortie d'erreur de `sf agents route`. Quand il écrit le fichier, il y remet ces entrées telles quelles. Seul un fichier qui ne peut pas être la couche (pas du
JSON, ou sans ses sections) est refusé, et un fichier d'une version plus récente de la couche demande de mettre à jour le CLI, pas de supprimer le fichier. Le registre ne fait qu'ajouter des lignes :
une ligne qu'un CLI plus ancien ne sait pas lire est ignorée et comptée, jamais réécrite.

```bash
sf agents routing promote multi-file-feature      # copie le déplacement dans modules.harness.routing, en changement relisible
sf agents routing promote --provider codex        # quand les deux agents ont déplacé le type différemment
sf agents routing reset multi-file-feature        # annule les déplacements automatiques du type
```

`promote` écrit le palier dans `modules.harness.routing.kinds` par le même remplacement atomique, qui détecte les modifications, que `sf agents enable`, retire l'entrée locale et la journalise. Une
surcharge partagée couvre tous les agents : deux déplacements qui diffèrent demandent `--provider`. Un type que le manifeste surcharge déjà est ignoré : le choix du développeur l'emporte. Relisez le
changement, lancez `sf agents refresh --scope shared` pour régénérer les agents de palier et commitez les deux. `reset` remet le type sur le routage partagé ou sur la grille et rouvre ses preuves,
pour que les mêmes exécutions ne le déplacent pas de nouveau à la prochaine capture (un déplacement caduc qui ne routait plus rien est effacé sans les rouvrir) ; une surcharge partagée n'est pas
modifiée.

### Le rapport

`sf agents routing report [--json]` est en lecture seule. Il montre, par type de tâche et palier, les délégations, le nombre censuré, le taux de succès, le coût et la durée p95 et le coût attendu de
livraison, puis les mêmes exécutions **par version** (dans l'ordre où les versions sont apparues, celle en service marquée `(current)` et, quand elle a pris la main à une autre, `window since <date>`,
les exécutions de `version unknown` en dernier, et leur nombre dans les totaux du registre), les délégations
qu'[un blocage partagé a empêchées de compter comme échecs](#un-blocage-partage-n-est-pas-un-echec) et les affirmations qui n'ont pas tenu (`blockerExcused` et `blockerUnverified` dans les totaux du
registre), et, par ticket selon la complexité (et la nature), la médiane et le p95 du coût, du **temps actif** des délégations, et du temps **entre le premier In progress et le premier Human testing**
(In review pour un ticket qui le saute), tiré des transitions de statut que `workflow-cli.sh` a enregistrées. Un ticket qui a une délégation sans coût est une borne basse : il est compté à part des
médianes et du p95, comme un ticket dont le coût repose sur un [prix estimé](#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas). Un agent repris est une seule délégation, et le rapport dit
combien d'arrêts supplémentaires il a comptés. Il nomme aussi les versions valorisées comme une autre version (`Estimated:`), les délégations revalorisées aux prix de ce CLI (`Repriced:`), les modèles
sans prix, l'état de la capture de chaque agent, les erreurs de capture des 7 derniers jours (`Capture errors: 2 in 7 days (last 2026-11-06, ledger: …)`, ou `none`), les maintiens et les déplacements
locaux que personne n'a promus. `--json` est versionné (`reportVersion: 3` : chaque ligne de palier a gagné `currentVersion` et `versions`, chaque version un `windowSince` (l'instant où sa fenêtre
commence, `null` pour la première version d'un palier), et les totaux du registre `versionUnknown`). Le coût attendu de livraison d'un palier est celui de sa version en service, sur sa fenêtre. Les
preuves d'un déplacement, que `promote` copie dans son entrée de journal, nomment la version exacte, jamais la famille ; ce que `promote` écrit dans le manifeste est un nom de palier. `sf status`
porte une ligne `routing:` avec la version de la grille et les surcharges du projet, les déplacements non promus, les maintiens notables et l'état de la capture, et une précondition `tierAgents` pour
les agents de palier présents sur le disque (voir [`sf status`](./sf-status.md#agents-de-palier)).

Le rapport dit ce qu'il ne voit pas : les jetons que la session dépense à planifier, discuter et relire ne sont mesurés par aucun hook d'hôte, donc le coût d'un ticket est le coût de ses délégations.
Un ticket est compté dès qu'il a une délégation enregistrée ; le rapport ne sait pas s'il est arrivé à Done, et le temps d'un ticket suppose que les transitions aient été enregistrées dans ce clone.

### Réglages

Tous facultatifs ; les valeurs par défaut s'appliquent à l'omission, donc les anciens manifestes restent valides et `sf update` n'exige aucune migration.

```json
{
  "modules": {
    "harness": {
      "routing": {
        "adjust": {
          "enabled": true,
          "window": 20,
          "escalate": { "failures": 3, "of": 10 },
          "deescalate": { "successes": 8, "failures": 0 },
          "trialShare": 0.1,
          "trialCooldownDays": 14,
          "costBand": 0.1,
          "maxDurationMs": 900000,
          "prices": {
            "gpt-6.1-sol": { "input": "0.30", "output": "1.20", "cacheRead": "0.03" },
            "some-long-context-model": {
              "input": "1.00",
              "output": "4.00",
              "longPrompt": { "abovePromptTokens": 200000, "input": "2.00", "output": "8.00" }
            }
          }
        }
      }
    }
  }
}
```

`enabled: false` arrête les déplacements et les essais ; les résultats restent enregistrés. Les `prices` sont en USD par million de jetons, en chaînes décimales strictement positives ; un `cacheRead`
absent vaut un dixième de `input` et un `cacheWrite` absent 1,25 fois sa valeur. Un bloc `longPrompt` donne les tarifs d'un appel dont le prompt dépasse `abovePromptTokens`.

Une limite demeure : les champs des charges de hooks ont été relevés sur une session Claude Code et une session Codex réelles et sont exercés par ces fixtures, mais les hôtes peuvent les changer.

## Le hook de garde

Un garde-fou du workflow refuse une transition et nomme la suite à donner. Il ne nomme jamais le moyen de le contourner : une échappatoire (`SF_WORKFLOW_BYPASS_*`, `--skip-local-ci`) et le label de
nature qui saute Human testing sont à appliquer par le développeur. `sf agents guard --host <claude-code|codex>` y tient l'agent. C'est la commande d'un hook `PreToolUse` que le harness écrit dans
`.claude/settings.json` (matcher `Bash|PowerShell`, délai de 10 secondes) et dans `.codex/hooks.json` (matcher `Bash`), lors de `sf new`, `sf update` et `sf agents refresh`. Elle lit l'événement
d'outil sur l'entrée standard et affiche la décision de refus de l'hôte, ou rien :

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Refused by the SaaSFoundry guard hook: … Stop, report the guard's refusal to the developer and ask. …"
  }
}
```

Se taire laisse le flux de permissions normal de l'hôte en place : le hook n'autorise jamais un appel, il en refuse un, ou, en mode `warn`, [ajoute du contexte](#les-modes) et laisse le flux en place.
Elle sort toujours avec 0 et laisse passer en cas d'échec. Une charge qu'elle ne sait pas lire (pas du JSON, plus de 1 Mio) laisse l'appel passer et est écrite dans le
[journal des erreurs de capture](#capture-et-signaux), que `sf status` compte. Ne la lancez à la main que pour tester un hook.

**Quand la ligne change.** La fusion reconnaît une ligne de garde écrite par le harness à son cadre, quel que soit le filtre qu'elle porte : elle commence par `p=$(cat); `, sa fonction `run` passe la
charge à `agents guard --host <hôte>`, et elle finit sur le repli `saasfoundryai` du PATH. Une ligne livrée par une version et une ligne écrite par un build non publié de la branche de travail sont
toutes deux remplacées, à la place qu'occupait leur groupe : un fichier ne garde jamais deux groupes de garde, et une seconde exécution n'écrit rien. Un hook écrit par le projet (une autre commande,
ou la ligne du harness suivie d'un ajout) est gardé, avec son groupe. Dans ce dépôt, `sf agents refresh --scope shared` met aussi les trois modèles `settings.json` du scaffold aux mêmes hooks et
règles (#1486).

**Ce qu'elle refuse.** Pour tout le monde, la session principale comprise :

| Règle                     | L'appel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Variable de contournement | Une affectation `SF_WORKFLOW_BYPASS_<X>=…` devant une commande, dans `export`, `declare -x`, `typeset -x`, `env`, `bash -c '…'` ou `eval`, derrière un enveloppeur (`timeout`, `sudo`, `script`, `watch`, `arch`…), ou une variable posée par `printf -v` ou `read`. `SF_WORKFLOW_BYPASS_REASON` seule, et le nom comme simple argument (`grep SF_WORKFLOW_BYPASS_PUSHED_GUARD fichier`), sont permis                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Saut de la CI locale      | `--skip-local-ci` passé à `workflow-cli.sh`, `github-pr-cli.sh` ou un adaptateur de board (`github-projects-cli.sh`, `jira-cli.sh`), aussi via `bash <chemin>`. `grep -- --skip-local-ci` est permis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Label de nature           | `gh issue edit … --add-label nature:internal\|nature:bundled-pr` (aussi `--add-label=` et une liste de labels), et `gh api` qui en écrit un. Retirer `nature:user-facing`, et lire les labels, sont permis. Dans un projet Jira, `curl` vers l'API REST et `acli jira workitem create\|edit` qui en écrivent un sont refusés aussi, alors qu'une recherche, un commentaire et un retrait passent (écrivez un retrait en toutes lettres, `{"remove":"nature:internal"}` : un retrait que la ligne compose de morceaux peut être refusé) ; le contenu d'un fichier (`-d @fichier`, `--from-json`), une variable ou un script que la ligne ne montre pas, un label que la ligne compose de morceaux ou écrit avec des échappements `\u`, un appel confié à un autre lanceur (`find -exec`, `docker run`), un autre client HTTP et les outils MCP ne sont pas vus |
| Marqueur de routage       | Une affectation `SF_WORKFLOW_ROUTED=…` (aussi `+=`), aux mêmes endroits qu'une variable de contournement, `printf -v` et `read` compris. `workflow-cli.sh create-ticket \| create-subtask \| create-epic` la pose pour le seul appel qui atteint le script du board, lequel refuse une création sans elle (#1543) ; ce n'est ni un secret ni une frontière de sécurité, un fichier de script qui la pose échappe au hook, et personne d'autre ne la pose. `update-status` et la fermeture d'un spike la posent aussi pour l'appel qui déplace ou ferme un ticket, avec `SF_WORKFLOW_SYNC_MOVE` pour la synchronisation d'une pull request, refusée aux mêmes endroits (#1578)                                                                                                                                                                                 |

et, **pour un agent délégué seulement**, c'est-à-dire un événement d'outil avec un `agent_id` (Claude Code l'ajoute à chaque événement émis dans un sous-agent), ou un appel dont le répertoire de
travail, le `cd` ou la cible de `git -C` est sous `.claude/worktrees/` ou `.codex/worktrees/` :

| Règle                        | L'appel                                                                                                                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consentement à la délégation | `sf agents delegation allow\|decline\|clear`, quelle que soit la façon d'écrire le CLI                                                                                                                                                |
| Pull request prête           | `ready-pr` de l'un des trois scripts (`workflow-cli.sh`, `github-pr-cli.sh` et le raccourci de `github-projects-cli.sh`), et `gh pr ready` (pas `--undo`)                                                                             |
| Fusion                       | `gh pr merge`, et `gh api …/pulls/<n>/merge`                                                                                                                                                                                          |
| Nature à la création         | `create-ticket … --nature internal\|bundled-pr`, par `workflow-cli.sh` ou par `github-projects-cli.sh`                                                                                                                                |
| Décision sur un spike        | `workflow-cli.sh decide …`, `spike revive …` et `spike convert …` ([la décision sur un spike](/fr/workflow/github-integration#la-decision))                                                                                           |
| Exécution complète des tests | `npm test`, `npm run test:pre-push\|test:full\|test:docker*` et `molten ci run`, hors de `sf ci queue run --` ([plus bas](#une-execution-complete-hors-de-la-file))                                                                   |
| Limite de la file            | `sf ci queue limit <n\|default>`, qui fixe combien d'exécutions complètes des tests un clone accepte à la fois ([plus bas](#la-limite-de-la-file))                                                                                    |
| Réécriture d'une ligne       | Un `git push` qui réécrit ou supprime une ligne, ou une branche qu'aucune commande ne réécrit : `--force`, `-f`, `--force-with-lease`, `+<refspec>`, `--mirror`, `--delete`, `:<branche>` ([plus bas](#une-ligne-reecrite-a-la-main)) |

Les mêmes appels depuis le checkout principal sont permis : la session et le développeur les lancent. La commande est lue comme un shell la lit : guillemets, `;` `&&` `|` et sauts de ligne,
`bash -c '…'`, `eval`, `env`, heredocs et here-strings sont examinés, sur trois niveaux. La commande que lance `sf ci queue run -- <commande>` est lue aussi, comme une commande à part entière
([plus bas](#ce-que-la-file-lance-est-lu-aussi)). Elle ne développe ni `$(…)` dans une chaîne, ni une variable.

### Une commande de plus de 32 Ko

La garde la refuse à tout agent, avant qu'une autre règle la lise, quel que soit le mode de la [règle sur la forme des commandes](#une-ligne-de-shell-qui-n-est-pas-une-commande-simple). Un hôte laisse
passer un appel quand sa garde met trop de temps : une ligne remplie d'espaces ou d'affectations était donc un moyen de contourner toutes les règles. L'agent écrit le texte dans un fichier avec son
outil de fichiers, qui n'a pas cette limite, puis donne ce fichier à une commande courte.

### La création d'un projet Jira

[`sf workflow use <modèle> --create-project`](./sf-workflow.md#creer-le-projet-jira-use-create-project) crée un projet Jira une fois qu'une personne en a tapé la clé dans son terminal. La garde refuse
à tout agent, la session principale comprise :

- `sf workflow use … --create-project` sans `--dry-run`, quelle que soit la façon d'appeler le CLI ;
- tout `sf workflow use` sur une ligne qui ouvre un pseudo-terminal (`script`, `expect`, `unbuffer`, `tmux`, `ssh -t`, le module `pty` d'un interpréteur…), ou dans un appel qui demande un terminal à
  son hôte (`"tty": true` de l'`exec_command` de Codex), car dans un terminal la commande propose d'elle-même de créer un projet.

Un simple `sf workflow use` reste permis : le shell d'un agent n'a pas de terminal, donc rien n'est demandé et rien n'est créé. Seul le CLI pose le marqueur `SF_WORKFLOW_ROUTED` pour la création.

**Ce qui tient encore sans la garde.** Elle ferme le chemin ordinaire, pas tous les chemins : un fichier de script qui ouvre un pseudo-terminal et tape la clé n'est pas vu, pas plus qu'un hôte qui
donne un vrai terminal à son agent sans que l'appel le dise. Sur un hôte sans garde (Kimi Code), la seule barrière est la question elle-même. La vraie limite est le compte de mise en place : ne gardez
pas son jeton sur une machine où un agent travaille sans surveillance.

### Une exécution complète hors de la file

`sf ci queue run -- <commande>` ([`sf ci`](./sf-ci.md)) tient les exécutions complètes des tests d'un clone dans sa limite (`modules.harness.tests.maxConcurrentFullRuns`, une par défaut), et jusqu'à
#1471 cela ne valait que pour les agents qui suivaient la documentation. Pour un agent délégué, le hook refuse désormais les commandes qui lancent une exécution complète quand elles ne passent pas par
la file :

- `npm test`, quoi qu'il suive (`npm test -- <spec>` aussi), et ses formes courtes `npm t` et `npm tst` ; `npm run test`, `npm run-script test` ;
- les scripts de npm qui installent d'abord puis lancent `test` : `npm install-test` (`npm it`), `npm install-ci-test` (`npm cit`) et `npm clean-install-test` (`npm sit`) ;
- `npm run test:pre-push` et `npm run test:full` ;
- `npm run test:docker` et chaque `npm run test:docker:<voie>` (`normal`, `full`, `scenario`, `images`), sauf `npm run test:docker:list`, qui ne fait qu'afficher une voie ;
- `molten ci run …`, le pipeline Molten.

Le refus nomme la forme avec file de la commande que l'agent a tapée, `sf ci queue run --ticket <n> -- npm run test:pre-push`, et `sf ci queue status` pour voir qui détient les créneaux. La forme avec
file se copie telle quelle : le wrapper et les affectations que l'agent a écrits y restent (`timeout 3600 npm test` devient `sf ci queue run --ticket <n> -- timeout 3600 npm test`, et `CI=1 npm test`
devient `… -- env CI=1 npm test`, puisque la file lance un programme, pas une ligne de shell), un mot qui demande des guillemets est mis entre guillemets, et une commande trop longue pour être répétée
n'est pas coupée : le refus dit de placer `sf ci queue run --ticket <n> --` devant elle. Il n'ajoute aucune échappatoire : un agent qui ne peut pas attendre un créneau s'arrête et le dit.

- **Autorisé :** la même commande derrière `sf ci queue run --`, quelle que soit la façon d'écrire le CLI (`sf`, `npx saasfoundryai`, `node bin/sf.js`, le binaire installé), `--help`, et tout ce que
  la règle ne nomme pas : `npm run build`, `npm run lint`, `npm run test:unit`, `npm run test:staged`, `npx jest <chemin>`, `molten ci status`.
- **Qui :** les mêmes appelants que les règles ci-dessus, un agent délégué seulement. La session et le développeur, dans le checkout principal, lancent les suites comme ils veulent. Un appel qui
  s'exécute dans un worktree d'agent compte comme délégué quel que soit son auteur : la session qui construit un changement trivial dans un worktree à elle met donc aussi ses exécutions complètes en
  file.
- **Comment c'est lu :** comme toute règle, de la façon dont un shell le lit : guillemets, barres obliques inverses et chaînes ANSI-C (`np''m test`, `"npm" test`, `$'\x6e\x70\x6d' test`),
  `bash -c '…'`, et les wrappers qui lancent un autre programme, avec les options de chacun qui prennent une valeur : `env -u FOO npm test`, `sudo -u me npm test`, `timeout -s KILL 600 npm test`,
  `nice -n 10 …`, `xargs -I {} npm test`, `nohup`, `time`. Une option entre npm et sa commande est lue aussi (`npm --prefix web test`, `npm -w api run test:full`, `npm -s t`) : les options de npm qui
  prennent une valeur et que le garde ne liste pas (`npm --color always test`) sont lues des deux façons, comme un drapeau et comme une option avec valeur, et l'appel est refusé si l'une des lectures
  est une exécution complète. `npx npm test` et `npm exec -- npm test` lancent le programme qu'on leur donne, et sont lus comme lui.
- **Limites :** la règle ne lit que `npm` et `molten`. Elle lit la commande, pas ce qu'un script fait une fois lancé : `bash scripts/check.sh`, `npx jest` sans chemin, `pnpm test` et un script du
  projet qui lance les suites à l'intérieur ne sont pas vus. Une seule spec se lance avec `npx jest <chemin>` ou le script unitaire du projet, qu'aucune règle ne nomme ; `npm test -- <spec>` est
  refusé comme tout `npm test`, car un chemin après `--` ne distingue pas une spec d'un motif qui les désigne toutes. Un projet qui veut mettre un autre script en file doit le placer lui-même derrière
  le wrapper.

### Ce que la file lance est lu aussi

`sf ci queue run [--ticket <n>] [--stage <nom>] [--wait <min>] [--no-wait] [--no-reuse] -- <commande>` lance la commande qu'on lui donne, sans shell. Un garde qui ne lirait que le premier programme
d'une ligne prendrait la file pour l'appel entier, et la file cacherait tout ce qui la suit à chacune des règles ci-dessus : la forme que demande le refus serait un moyen de contourner le garde. Le
hook lit donc la commande que la file lance (les mots après le premier `--`, ou à partir du premier mot qui n'est pas une option de la file) **comme une commande à part entière**, en plus de la ligne,
et chaque règle s'y applique pour les mêmes appelants. Pour un agent délégué, `sf ci queue run -- gh pr merge 12`, `… -- gh pr ready 12`, `… -- gh issue edit 1 --add-label nature:internal`,
`… -- <workflow-cli.sh> ready-pr 1471`, `… -- <workflow-cli.sh> update-status … --skip-local-ci`, `… -- env SF_WORKFLOW_BYPASS_NATURE_GUARD=1 true` et `… -- bash -c "gh pr merge 12"` sont refusés
comme la commande seule, quelle que soit la façon d'écrire le CLI (`sf`, `saasfoundryai`, `node bin/sf.js`, `npx saasfoundryai`, le binaire installé), derrière un wrapper (`timeout`, `env`, `nohup`),
et quand une file en lance une autre. Ce que la file lance est aussi le seul endroit où une exécution complète des tests est permise : un `npm test` avec file, ou un `bash -c "npm test"` avec file,
n'est pas refusé. La règle de forme du shell lit de la même façon : `sf ci queue run -- bash -c '…'` est un script en ligne, comme `bash -c '…'`.

Les mots `ci queue run` sont lus où qu'ils se trouvent dans une commande, quel que soit le programme qui les lance : une liste de lanceurs serait un moyen de contourner la règle le jour où un agent en
écrit un autre. Un texte qui les contient dans un seul mot entre guillemets (`grep -rn "ci queue run -- gh pr merge" docs`) n'est pas une commande. Une chaîne de files est lue jusqu'à une profondeur
que borne le garde (une ligne écrite pour faire grossir la lecture n'est pas lue au-delà, et ce qu'il a lu avant est toujours refusé).

### La limite de la file

`sf ci queue limit <n|default>` enregistre `modules.harness.tests.maxConcurrentFullRuns`, le nombre d'exécutions complètes des tests qu'un clone accepte à la fois : combien d'exécutions cet ordinateur
accepte, c'est au développeur de le dire, et un agent délégué qui l'augmenterait lèverait la limite à laquelle il est tenu. Pour un agent délégué, le hook le refuse, comme il refuse les autres choix
qui reviennent au développeur (`sf ci policy set`, et `sf ci generate`, qui écrit le workflow GitHub à partir de ce placement : `--dry-run` et `--help` restent permis), et il nomme
`sf ci queue status` pour voir qui détient les créneaux. `sf ci queue limit --help`, `sf ci queue status` et `sf ci queue run …` sont permis, de même que la session et le développeur dans le checkout
principal.

### Une ligne réécrite à la main

`sf workflow line sync` réécrit les lignes de jalon et de flux sous un bail sur le commit qu'elle a lu, en un seul push atomique, et `line move` et `line land` poussent sur une ligne et la suppriment
([`sf workflow`](./sf-workflow.md)) ; chacune refuse un agent délégué. Un agent délégué qui lançait `git push --force` sur une ligne faisait à la main ce que ces commandes prennent soin de ne pas
faire : tous les autres clones, et toutes les pull requests vers la ligne, détiennent ce que le push remplace (#1473). Pour un agent délégué, le hook refuse désormais un `git push` dont la destination
est une ligne et dont la forme la réécrit ou la supprime.

- **La destination.** Une ligne est la branche qu'un motif de `workflow.branchNaming` nomme : une ligne de jalon (`milestone/{version}`), une ligne de flux (`stream/{name}`) et une ligne de release
  (`rc-{version}`). Les branches que `line sync` ne réécrit jamais sont refusées avec elles : `workflow.workingBranch`, `workflow.prTargetBranch`, `workflow.releaseBranch`, les noms de tronc (`main`,
  `master`, `develop`, `trunk`) et tout ce qui commence par `rc-`. Le hook lit des noms, pas git, les jalons ni la forge : un flux que le manifeste ne déclare pas encore, ou une ligne qu'un autre
  clone a créée et que celui-ci n'a pas récupérée, est une ligne aussi, et toute ligne que `sf workflow line list` rapporte y figure. Les motifs par défaut sont lus **en plus** de ceux du manifeste :
  le manifeste est celui du worktree où l'agent travaille, et y renommer un motif ne lève rien. Quel que soit le remote que le push nomme, la branche est lue : le garde ne distingue pas origin d'un
  fork.
- **La forme.** `--force` et `-f` (seuls ou groupés : `-fu`, `-uf`), `--force-with-lease` avec ou sans valeur (`--force-with-lease=<ref>:<sha>` est lu comme un force : le bail dit ce que le push
  attend, pas que la ligne peut être réécrite), un refspec en `+` (`+HEAD:milestone/1.7.0`), `--mirror`, `--delete` et `-d`, une source vide (`:milestone/1.7.0`), `--all` qui porte un force ou une
  suppression, et `--prune` avec `--all` ou un motif. `--force-if-includes` ne force rien à lui seul.
- **Lu comme git le lit.** Une option se place avant ou après le remote et les refspecs, après `--` c'est un refspec, une option longue peut être abrégée jusqu'à ce qui n'est pas ambigu (`--force-w`,
  `--del`), `--no-force`, `--no-dry-run` et toute option `--no-<option>` annulent l'option qui les précède, et les options qui prennent une valeur comme mot suivant (`-o`, `--push-option`,
  `--receive-pack`, `--exec`, `--repo`, et `--recurse-submodules` : `--recurse-submodules no`) ne la laissent pas derrière elles comme un refspec. Celles que git ne lit qu'attachées
  (`--signed=<valeur>`, `--force-with-lease=<ref>:<sha>`) et les formes niées (`--no-exec`, `--no-recurse-submodules`) ne prennent aucun mot suivant : dans `--signed no origin`, `no` est le remote. Le
  premier opérande est toujours le remote (`--repo` ne sert qu'un push qui n'en a pas). Chacune de ces arités a été vérifiée contre git lui-même.
- **Le nom de la destination.** Le remote résout une destination comme `git push` la rapproche d'une ref, et le hook la lit de la même façon : `<branche>`, `refs/heads/<branche>` et `heads/<branche>`
  sont une seule branche, donc `HEAD:heads/develop` réécrit `develop`, tout comme `:heads/milestone/1.7.0` et `--delete heads/<branche>`. `tags/<nom>`, `remotes/<nom>` et `refs/tags/<nom>` ne nomment
  aucune branche de la ligne (git crée une branche de ce nom, ou refuse), et un tag n'est pas une branche : `--force origin tag <nom>` est permis. Plusieurs refspecs sont lus, de même que
  `git -C <dir> push`, `git -c <clé>=<valeur> push`, `git --attr-source <arbre> push`, une variable ou `env` devant, les guillemets, `bash -c '…'` et la commande qu'une file lance
  (`sf ci queue run -- git push …`).
- **Le programme, écrit d'une autre façon.** `git` est lu quelle que soit la casse (`GIT push`, `Git push`, qu'un système de fichiers qui ignore la casse exécute), `git-push` appelé par son propre nom
  (avec ou sans chemin : `/usr/lib/git-core/git-push`), `xcrun git push` (et `xcrun --sdk <sdk> git push`), et un alias donné sur la ligne de commande,
  `git -c alias.pf='push --force' pf origin HEAD:develop`, en minuscules ou en majuscules comme git le lit, le dernier donné l'emportant, sur huit niveaux au plus, et un alias de shell
  (`-c alias.x='!git push -f origin HEAD:develop'`) lu comme le script qu'il est. Les variables `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` avec `GIT_CONFIG_VALUE_<n>`, et `GIT_CONFIG_PARAMETERS` (ce que
  `git -c` laisse aux processus en dessous, sous ses deux formes) donnent à git la même configuration que `-c`, et sont lues de la même façon.
- **Une destination qu'il ne peut pas nommer.** Un push forcé ou qui supprime et qui ne nomme aucune branche va là où va la branche extraite (`git push --force`, `git push -f origin HEAD`). Le hook
  lit cette branche dans le fichier `HEAD` du checkout où la commande s'exécute, comme il lit [le checkout principal](#le-checkout-principal) (aucun processus `git`) : le répertoire de travail, un
  `cd` ou un `git -C`. Quand elle ne peut pas être lue (un HEAD détaché, que laisse un rebase en cours, un `GIT_DIR`, `--git-dir` ou `--work-tree` qui pointe ailleurs, un répertoire qu'on ne peut pas
  connaître sans shell, aucun checkout), quand le refspec est un motif (`+refs/heads/*:refs/heads/*`) ou contient une expansion que le shell fait et que le hook n'évalue pas (`"HEAD:$BRANCH"`, `$(…)`,
  un backtick), ou quand `push.default` vaut `matching`, `upstream` ou `tracking` sur la ligne de commande, le push pourrait réécrire une ligne, et il est **refusé**. C'est voulu : un agent qui nomme
  la branche qu'il pousse (`HEAD:<branche du ticket>`) n'est jamais refusé pour cela, donc refuser coûte un mot de plus, et laisser passer coûte une ligne réécrite sous tous les clones qui la
  détiennent. Il en va de même pour :
  - **une expansion d'accolades** (`HEAD:{develop,feature/x}`, `milestone/1.{5..6}.0`) dans un push qui force ou supprime : le shell fait plusieurs mots d'un seul, et l'un d'eux peut être une ligne.
    Un mot à accolades qui pourrait être une option (`{--force,}`) est refusé quoi que dise le push. Un glob (`*`, `?`, `[`) dans un refspec d'un tel push est un motif ;
  - **un push que `xargs` complète** (`printf HEAD:develop | xargs git push --force origin`, `echo '--force origin develop' | xargs git push`) : `xargs` ajoute au push les mots qu'il lit sur son
    entrée, un force, une suppression ou une branche parmi eux, et le hook ne les lit pas. Tout `git push` que `xargs` complète est refusé, un essai à blanc compris ; un agent qui a besoin d'un push
    dans un tube écrit la branche dans la commande ;
  - **un push que la ligne coupe à un backtick** (`git push --force origin HEAD:`printf
    develop``) : les mots que produit l'expansion du backtick sont d'autres mots du push. Il est refusé quand ce qui précède le backtick force, supprime ou nomme un refspec en `+` ou à source vide, quel que soit le [mode de la forme du shell](#une-ligne-de-shell-qui-nest-pas-une-commande-simple) (`warn`et`off`
    laissent passer la ligne, mais la destination qu'elle nomme n'est pas lue). Un push coupé qui ne fait qu'avancer une branche reste permis ;
  - **une configuration donnée par l'environnement** : `--config-env=remote.<nom>.push=<variable>` ou `GIT_CONFIG_KEY_<n>=remote.<nom>.push` avec une valeur venue d'une variable, que le hook ne peut
    pas lire, nomme l'endroit où va un push non qualifié : un tel push sans refspec est refusé, et un `push.default` lu dans l'environnement dans un push qui force l'est aussi.
- **Ce qui reste permis.** Tout ce qui ne réécrit ni ne supprime une ligne : un push qui ne fait qu'avancer une branche, une ligne comprise ; le force-push de la branche de ticket de l'agent, que le
  workflow demande après un rebase (`git push --force-with-lease origin HEAD:<branche du ticket>`), et sa suppression ; un essai à blanc (`--dry-run`, `-n`), qui n'envoie rien ; les tags ; `--all` et
  `--prune` qui ne portent ni force, ni suppression, ni motif.
- **Qui.** Les appelants des autres règles réservées à l'agent délégué : un événement d'outil avec un `agent_id`, ou un appel qui s'exécute dans un worktree d'agent. La session et le développeur, dans
  le checkout principal, poussent comme ils le veulent : une ligne se réécrit par les commandes de ligne, que le développeur lance dans la session de coordination.
- **Le refus.** Il dit ce que le push réécrirait ou supprimerait et de quelle sorte de branche il s'agit, nomme la commande de ligne que le développeur lance pour le faire (`sf workflow line sync`,
  `sf workflow line land` pour une suppression ; `--dry-run` imprime ce qu'elle ferait et ne change rien), dit qu'aucune commande ne réécrit la branche de travail, la branche de release ni une ligne
  de release, et demande à l'agent de s'arrêter, de dire quelle ligne il voulait changer et pourquoi, et de demander. Il ne nomme aucun moyen de contourner le garde, et aucune échappatoire ne le lève.
- **Limites.** La règle lit la commande que l'agent a écrite, et les alias et la configuration qu'elle donne à git sur cette commande. Un force qui vient de la configuration du dépôt
  (`remote.<nom>.push` dans `.git/config`, `push.default` à cet endroit), d'un alias d'un fichier de configuration, d'un fichier de configuration qu'une variable nomme (`GIT_CONFIG_GLOBAL=<fichier>`,
  `GIT_CONFIG_SYSTEM=<fichier>`, que git lit et qui peut porter un refspec en `+` du remote), d'un alias dont une variable contient la valeur (`git --config-env=alias.x=P x …`), d'un script, d'un push
  dans un script que `xargs` complète (`xargs -I{} sh -c 'git push …'`, que seule la règle de forme du shell refuse, en mode `refuse`), d'une fonction du shell, d'une option qu'une variable développe
  (`git push $FLAGS …`, dont le hook n'évalue pas l'expansion : il refuse une expansion dans un refspec, pas celle qui cache une option), d'un programme qu'un autre programme lance
  (`find -exec git push …`, `parallel`, `env -S`), d'un programme dont un glob ou une expansion écrit le nom (`/usr/bin/gi? push`), ou un appel à la forge (`gh api` qui déplace ou supprime une ref,
  `gh repo sync --force`) n'est pas vu. Deux lectures se trompent du côté du refus : `git` est lu quelle que soit la casse, donc un `GIT push` qu'un système de fichiers sensible à la casse
  n'exécuterait pas est refusé quand même, et une accolade entre guillemets (`'HEAD:{a,b}'`), que le shell laisse telle quelle, est lue comme une accolade qu'il développe, puisque le hook voit les
  mots dont les guillemets sont déjà retirés. Les branches de travail, de cible des PR et de release sont lues dans le manifeste du worktree : un projet qui les nomme autrement que `main`, `master` ou
  `develop` les voit protégées tant que ce manifeste le dit, et un agent qui édite sa propre copie lève ce nom. La liste de refus est celle de `line sync`, à une différence près : la branche par
  défaut d'origin n'est pas lue, car cela demande un appel à git.

### Une machine que le développeur prête

[`sf ci machine analyze`](/fr/cli/sf-ci#preter-une-machine) se connecte en SSH à une machine pour la lire, et `sf ci machine commit` enregistre dans `ci.resources.machines` ce que son propriétaire en
engage. Les deux reviennent au développeur : la première demande son propre consentement aux commandes exactes qu'elle lance, la seconde sa validation de ce qu'elle écrit, et aucun agent ne peut les
donner de lui-même. Pour un agent délégué, le hook refuse une exécution réelle de l'une comme de l'autre (`ci-machine-analyze`, `ci-machine-commit`) : le refus dit que le consentement du développeur
est nécessaire, et nomme la forme qui ne se connecte à rien et n'écrit rien (`sf ci machine analyze <label> --dry-run` affiche les commandes, `sf ci machine commit <label> --dry-run` affiche le
changement). `--dry-run` et `--help` restent permis, de même que la session et le développeur dans le checkout principal. La ligne du hook nomme les mots `ci` et `machine` : un appel qui contient les
deux atteint le garde, et aucune autre commande n'en paie le prix. La règle se lit comme les autres (guillemets, wrappers, `--` entre les mots, et la commande que la file lance) ; le refus ne répète
jamais ce que l'agent a passé, puisqu'un alias SSH ou une adresse ne doit pas atteindre un journal.

Les deux commandes demandent aussi une permission dans `.claude/settings.json` (`Bash(sf ci machine analyze*)` et `Bash(sf ci machine commit*)`, pour chaque façon dont un projet lance sa CLI), jamais
autorisées, pour qu'un hôte qui n'exécute pas le hook demande quand même.

[`sf ci machine join`](/fr/cli/sf-ci#rejoindre-la-ci) est la troisième du groupe (`ci-machine-join`) : elle enregistre comment une machine prêtée participe à la CI, comme runner auto-hébergé GitHub ou
pilotée par un exécuteur, et pour un runner elle affiche le kit qui enregistre la machine. Elle ne lance rien sur la machine et ne voit jamais de jeton d'enregistrement, mais ce qu'elle enregistre
décide de ce qui tourne sur la machine et de ce que lit la vérification « PR prête » : un agent délégué ne l'exécute donc jamais pour de vrai. Le refus dit que le kit est lancé sur la machine par le
développeur, qu'un jeton n'est jamais un argument, et nomme la forme qui n'enregistre rien (`sf ci machine join <label> --as runner --dry-run` affiche le changement et le kit). `--dry-run` et `--help`
restent permis, comme pour les autres. Elle demande aussi une permission dans `.claude/settings.json` (`Bash(sf ci machine join*)`, pour chaque façon dont un projet lance sa CLI), jamais autorisée.

[`sf ci machine verify`](/fr/cli/sf-ci#verifier-les-limites-d-un-runner) est la quatrième (`ci-machine-verify`) : comme `analyze`, elle se connecte en SSH à la machine, en lecture seule, pour dire si
les limites de son engagement sont en vigueur sur le service de son runner. Elle n'y change rien, mais la connexion est au développeur de la consentir, et ce qu'elle lit décrit une machine qui peut
servir d'autres personnes : un agent délégué ne l'exécute donc jamais pour de vrai. Le refus nomme la forme qui ne se connecte à rien (`sf ci machine verify <label> --dry-run` affiche les commandes).
`--dry-run` et `--help` restent permis, et elle demande aussi une permission dans `.claude/settings.json` (`Bash(sf ci machine verify*)`, pour chaque façon dont un projet lance sa CLI), jamais
autorisée.

[`sf ci machine remove`](/fr/cli/sf-ci#retirer-une-machine) est la cinquième (`ci-machine-remove`) : elle retire une machine de `ci.resources.machines` et déplace les sortes de travail qui y
tournaient, ce qui change ce que lit la porte de la pull request prête et ce que font tourner les workflows autant qu'en ajouter une, et où va une sorte de travail quand sa machine part est au choix
du développeur. Un agent délégué ne l'exécute donc jamais pour de vrai. Le refus nomme la forme qui n'écrit rien (`sf ci machine remove <label> --dry-run` affiche le retrait et nomme les sortes de
travail qui n'auraient plus nulle part où tourner). `--dry-run` et `--help` restent permis, et elle demande aussi une permission dans `.claude/settings.json` (`Bash(sf ci machine remove*)`, pour
chaque façon dont un projet lance sa CLI), jamais autorisée.

### Le checkout principal

Des agents de plusieurs hôtes et le développeur peuvent travailler dans un même dossier, comme plusieurs développeurs sur un même dépôt : chaque ticket se construit dans un worktree à lui, et le
checkout principal reste sur `workflow.workingBranch`. Quand une session a mis de côté (stash) le changement du développeur puis basculé le checkout partagé sur sa branche de ticket, le travail de
l'autre session a changé de branche sous elle (#1332). Pour tout le monde, donc, et **dans le checkout principal seulement** (un worktree lié n'est pas concerné), le hook refuse :

| Appel          | Refusé                                                                                                                                                            | Permis                                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git switch`   | toute branche autre que la branche de travail ; `-c`, `-C`, `--orphan`, `--detach`, `-`                                                                           | `git switch <workingBranch>`, `--help`                                                                                                                     |
| `git checkout` | `-b`, `-B`, `--orphan`, `--detach`, `-`, et un opérande qui peut nommer une branche ou un commit (`fix/12-x`, `HEAD~1`) autre que la branche de travail et `HEAD` | tout ce qui suit `--`, `-p`, `<tree-ish> <chemin>…`, un opérande qui ne peut pas être un nom de branche (`.`, `./x`, `.env`, `src/*.ts`, un chemin absolu) |
| `git stash`    | tout ce qui déplace des changements ou supprime un stash : seul, `push`, `save`, `pop`, `apply`, `drop`, `clear`, `branch`                                        | `list`, `show`, `create`, `store`                                                                                                                          |

`git checkout README` est ambigu (une branche ou un fichier) et il est refusé : le refus dit d'écrire `git checkout -- README` ou `git restore README`. Le refus nomme la commande de worktree à
utiliser à la place, une commande par appel : `git fetch origin`, puis `git worktree add <chemin> -b <branche du ticket> origin/<workingBranch>`.

Le hook distingue les deux par l'entrée `.git` la plus proche du dossier où la commande s'exécute (son dossier de travail, un `cd` ou `git -C`) : un dossier est le checkout principal, un fichier dont
le `gitdir:` pointe dans `<common-dir>/worktrees/<nom>` est un worktree lié. Aucun processus `git` ne tourne. Tout le reste (un sous-module, `--git-dir`, `--work-tree`, `cd ~`, pas de checkout) n'est
pas deviné : l'appel passe. La branche de travail est lue dans le `.saasfoundry.json` le plus proche ; sans elle, tout changement de branche est refusé. La ligne du hook laisse atteindre le CLI à une
charge qui mentionne `checkout`, `switch` ou `stash` ; celle qu'écrivait la v1.3.0 ne le faisait pas, et un rafraîchissement la remplace.

### Une ligne de shell qui n'est pas une commande simple

`AGENTS.md` demande à un agent de s'en tenir à une commande simple par appel de shell. Un hôte ne peut pas analyser une ligne qui enchaîne des commandes, en substitue une dans une autre ou lance un
script en ligne avant son exécution : il demande donc une permission à chaque appel de ce genre, même quand chaque commande qu'il contient est permise, et le développeur est sollicité pour ce que
l'agent aurait pu découper. Après les règles ci-dessus, le hook lit la **forme** de la ligne et refuse ce qui n'est pas une commande simple. Ce n'est pas une échappatoire : le refus demande à l'agent
de réécrire son appel, et il nomme la construction et le découpage à faire (`1. cd apps/site 2. npm install`). Sur Claude Code, il ne lit que l'outil Bash, car une ligne PowerShell se cite autrement ;
sur Codex, il lit les mêmes constructions, et un vecteur d'arguments Codex `bash -lc '<ligne>'` vaut pour sa ligne.

| Construction                 | Refusé                                                                                                                                                | À la place                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Un enchaînement              | `a && b`, `a; b`, `a \|\| b`, deux lignes dans un appel (`cd dir && cmd` compris)                                                                     | Une commande par appel, dans l'ordre ; donnez le répertoire à la commande (`git -C <dir>`, `npm --prefix <dir>`) |
| Une substitution             | `$(…)`, accents graves, `<(…)` et `>(…)`, au premier niveau, entre guillemets doubles (où le shell les exécute) et dans un heredoc non cité           | Lancez la commande interne dans son propre appel, puis servez-vous de sa sortie dans le suivant                  |
| Une boucle, un groupe        | `for`, `while`, `until`, `if`, `case`, `select`, `{ …; }`, `( … )`, une définition de fonction, en position de commande                               | Un appel par élément, ou une commande qui prend tous les éléments                                                |
| Une tâche en arrière-plan    | un `&` qui ne fait pas partie d'une redirection                                                                                                       | L'option d'arrière-plan de l'hôte (`run_in_background` sur Claude Code)                                          |
| Un script en ligne           | `node -e`, `python3 -c`, `python3 - <<EOF`, `bash -c`, `eval`, un script envoyé dans un shell par un tube, aussi derrière `env`, `timeout` ou `xargs` | Écrivez le script dans un fichier avec l'outil de fichiers, puis lancez le fichier                               |
| Un fichier écrit par heredoc | `cat <<EOF > chemin`, `tee chemin <<EOF`                                                                                                              | Les outils de fichiers (Write, Edit)                                                                             |

Seul ce qui est en position de commande compte : `rg for src`, `git log --grep "if this; then"`, un `;` ou un `&&` entre guillemets, `find … -exec … \;`, `node script.js -e x` et
`python3 -m pytest -c conf` sont des commandes simples. Un tube, une redirection (`2>&1`, `&>`, `> fichier`), un commentaire, un test `[[ a && b ]]` et un heredoc donné à un programme qui ne fait que
le lire (`cat <<'EOF' | wc -l`, `git commit -F - <<'EOF'`) ne sont pas refusés non plus. Une substitution jamais refermée est refusée comme les autres, de même qu'un texte imbriqué sur plus de 24
niveaux, que l'analyseur ne lit pas plus loin.

**L'exception du message de commit, et ce qui a été mesuré.** L'idiome `git commit -m "$(cat <<'EOF' … EOF)"` est une substitution : par défaut il est refusé, avec la consigne d'écrire le texte dans
un fichier et de le passer par `git commit -F <fichier>`. Savoir si Claude Code demande une permission pour lui a été mesuré, sur Claude Code 2.1.325 lancé avec `--permission-prompts none` et la seule
commande autorisée :

| Règle autorisée        | L'appel                                                                              | Résultat                |
| ---------------------- | ------------------------------------------------------------------------------------ | ----------------------- |
| `Bash(git commit:*)`   | `git commit -m "$(cat <<'EOF' … EOF)"`, délimiteur entre apostrophes                 | exécuté, sans demande   |
| `Bash(git commit:*)`   | la même chose avec un `<<EOF` non cité                                               | refusé (aurait demandé) |
| `Bash(gh pr create:*)` | `gh pr create --title … --body "$(cat <<'EOF' … EOF)"`, délimiteur entre apostrophes | exécuté, sans demande   |

Sur Claude Code, le garde laisse donc exactement cette forme tranquille, pour `git commit` et pour `gh pr create` : un mot entre guillemets doubles qui est une substitution et rien d'autre, ne
contenant que `cat <<'DELIM' … DELIM` avec un délimiteur entre apostrophes. Tout ce qui l'entoure, une autre commande dans la substitution, une redirection, un délimiteur non cité ou entre guillemets
doubles, ou un autre programme est refusé. Le cas `gh pr create` va un pas au-delà de la décision consignée sur #1251, qui nomme `git commit` : c'est une entrée de `takesQuotedHeredocArgument` dans
`src/harness/shell-shape.ts`, et la retirer fait refuser aussi cette forme. Codex n'a pas été mesuré : sur Codex la forme est refusée comme toute autre substitution.

#### Les modes

Ce que fait le hook d'une telle ligne est un réglage du projet, `modules.harness.guard.shellShape` dans `.saasfoundry.json` :

| Mode     | Le hook                                                                                                                                                                                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refuse` | Refuse l'appel et nomme le découpage. C'est le défaut : **l'absence vaut `refuse`**, dans un projet neuf comme dans un projet mis à jour depuis une version antérieure. `sf update` n'écrit rien ; il affiche une ligne qui dit ce que fait désormais le garde.                               |
| `warn`   | Ne refuse pas : il affiche le même texte en `additionalContext`, que l'agent lit, et le flux de permissions propre à l'hôte continue, donc un hôte qui demande pour cette ligne demande toujours. Claude Code le prend en compte sur `PreToolUse` (vérifié sur 2.1.325) ; Codex le documente. |
| `off`    | Ne lit pas la forme d'une ligne.                                                                                                                                                                                                                                                              |

Les règles ci-dessus (une variable de contournement, `--skip-local-ci`, un label de nature et, pour un agent délégué, une fusion) s'appliquent dans tous les modes. Le hook lit le manifeste le plus
proche du répertoire de travail de l'appel (le worktree d'un agent a sa propre copie), puis `CLAUDE_PROJECT_DIR`, à chaque appel : un changement vaut donc dès l'appel suivant ; un manifeste illisible
ou une valeur inconnue valent `refuse`.

#### `sf agents shell-guard`

```bash
sf agents shell-guard status
sf agents shell-guard warn
sf agents shell-guard refuse
sf agents shell-guard off
```

`status` affiche le mode et son origine (`recorded in .saasfoundry.json`, ou le défaut) ; `refuse`, `warn` et `off` l'enregistrent comme défaut partagé de l'équipe, dans
`modules.harness.guard.shellShape`. C'est le seul qui l'écrit : il passe par le même remplacement atomique, qui détecte les modifications concurrentes, que `sf agents delegation`, conserve toutes les
autres clés du bloc harness et du bloc guard, n'écrit rien pour le mode déjà enregistré, et dit où commiter le changement (jamais directement sur une branche de travail protégée). Il échoue sur un
projet sans bloc `modules.harness`. `--json` affiche `{ "shellGuardVersion": 1, "shellShape": "warn", "source": "manifest", "changed": true }` (`changed` seulement quand un mode a été enregistré ;
`source` vaut `default` tant que rien ne l'est). Le schéma déclare le bloc et le laisse ouvert à une clé qu'une version ultérieure ajouterait ; un manifeste plus ancien reste valide, sans hausse de
`manifestVersion` ni migration. Le mode qu'utilise un projet est la décision du développeur : un agent ne le change jamais.

**Comment le développeur applique une échappatoire.** Dans Claude Code, `! <commande>` tapé dans la session s'exécute sans passer par l'outil Bash, donc le hook ne se déclenche pas ; sur n'importe
quel hôte, le terminal du développeur fait la même chose. Lancez l'un ou l'autre depuis le checkout principal.

**La ligne du hook.** C'est une ligne de shell, pas un `sf` nu, pour les raisons qui valent pour [le hook de capture](#capture-et-signaux). Elle lit la charge et sort avant que Node ne démarre, sauf
si le JSON brut de la charge mentionne `SF_WORKFLOW_BYPASS_`, `skip-local-ci`, `nature` (quelle que soit la casse), `addLabels`, `delegation`, `ready` ou `merge`, ou l'un des caractères et options
dont une ligne qui n'est pas une commande simple a besoin : `;`, `&&`, `||`, un saut de ligne (`\n` dans le JSON), `$(`, un accent grave, `<<`, `<(`, un `&` d'arrière-plan, une option d'interpréteur
(`node -`, `python … -`, `sh -`, `eval `, `deno eval`) ou un script envoyé dans un shell (`| bash`), ou, pour [la règle de l'exécution complète des tests](#une-execution-complete-hors-de-la-file) et
[la règle de la limite de la file](#la-limite-de-la-file) (#1471), `npm` suivi de `test`, `npm` suivi de ` tst`, ` it`, ` cit` ou ` sit` (les alias de `npm test` et de ses variantes avec installation,
qui ne contiennent pas `test`), `npm` suivi de ` t` comme mot entier (une espace avant le `t`, un caractère qui ne fait pas partie d'un mot après lui : `npm -s t`, `npm -w api t`, `npm  t` et
`npm t | tail` passent, alors que `npm run type-check` et `npm install typescript`, dont les mots commencent seulement par un `t`, ne passent pas), une tabulation (`\t` dans le JSON : aucune commande
d'agent n'en a besoin, et la copie de la charge sans ses barres obliques inverses transformerait `npm\tt` en `npmtt`), `molten` suivi de `run`, ou `queue` suivi de `limit`, ou, pour
[la règle de la réécriture d'une ligne](#une-ligne-reecrite-a-la-main) (#1473), `git` (quelle que soit la casse : `[Gg][Ii][Tt]`, puisqu'un système de fichiers qui ignore la casse exécute `GIT push`)
suivi de `push`. Les mots entre les deux morceaux d'une paire ne sont pas cherchés : une option, un `-C <dir>`, un `-c <clé>=<valeur>`, un `--`, un chemin (`/usr/bin/git`,
`/usr/lib/git-core/git-push`) ou un enveloppeur (`xcrun git`, `xargs git`) entre eux ne peut donc pas passer. Le filtre lit toute la charge, pas la commande : il ne distingue donc pas un push d'un
appel qui ne fait que mentionner les deux mots (`git log --grep push`, une description, un message de commit), qui démarre Node aussi, et le garde les autorise. Une charge de plus de 8000 caractères
va au garde sans filtre : un shell cherche une paire en un temps qui croît comme le carré du texte, et passé le délai de la garde l'appel partirait sans contrôle. Le filtre est volontairement un
sur-ensemble : une commande simple, un tube et une redirection ne paient aucun processus, une charge qui le franchit ne coûte qu'un démarrage rapide de Node, et aucun mot-clé n'est cherché (`for`,
`if`), car la description d'un appel est de la prose. Un shell retire les guillemets et les barres obliques inverses d'un mot : `pol''icy`, `li\ne`, `"line"` et `'ci' 'policy'` lancent ce que lancent
`policy`, `line` et `ci policy`, et aucun motif écrit en littéral ne les verrait. Le filtre compare donc la charge, puis une copie d'elle sans aucun guillemet ni barre oblique inverse (un `tr`,
quelques millisecondes, seulement quand la charge ne correspond pas déjà ; `sh` POSIX simple). Les caractères que seul le JSON brut contient (`\n`, un `&` avant le guillemet fermant) sont cherchés
dans la charge. Une chaîne ANSI-C (`$'\x6c'ine`, `$'\154'ine`, `$'\u006c'ine`) ne contient aucun mot, ni dans l'une ni dans l'autre de ces deux versions : les deux caractères `$'` laissent donc aussi
passer une charge, et le garde décode les échappements (`\xHH`, `\nnn`, `\uHHHH`, `\UHHHHHHHH`, `\cX`, `\n`…) avant de lire les mots. Un `$'` qui n'est pas une chaîne ANSI-C (`grep 'x$'`) coûte aussi
un démarrage de Node. Ce que les motifs de l'exécution complète des tests et du push coûtent à une commande ordinaire : `npm run build`, `npm install`, `npm run lint`, `npm run type-check`,
`molten ci status`, `sf ci queue status`, tout appel simple à `git` sauf un push (`git status`, `git log`, `git diff`, `git commit`, `git fetch`) et tout appel simple à `gh` sortent toujours avant que
Node ne démarre, tandis que `npm run test:unit`, `npm run test:staged`, `npm install une-lib-test`, `npm test --help` et un `git push` qui ne réécrit rien paient un démarrage de Node et le garde les
autorise : environ 60 à 90 ms mesurées sur un portable, là où un démarrage de Node nu prend environ 45 ms. Le garde lit les lignes du projet dans les réglages de son manifeste et la branche extraite
dans un fichier, et ne charge rien du moteur git de `sf workflow line`. Puis elle lance le CLI que le projet résout : `node_modules/.bin/saasfoundryai`, puis le `bin/sf.js` de ce dépôt quand `dist/`
est construit, puis `saasfoundryai` dans le PATH. `bin/sf.js` répond à `agents guard --host <claude-code|codex>` par une entrée dédiée qui ne charge que le garde (ni commander, ni une autre commande,
ni le registre) : un appel refusé coûte un démarrage de Node, quelques dizaines de millisecondes, là où le CLI complet prend une demi-seconde à une seconde ; toute autre forme (`--help`, un hôte
inconnu) est le CLI complet. Sans CLI, ou avec un CLI qui n'a pas `agents guard`, l'appel passe ; un CLI qui ne l'a pas sort avec un code non nul, et le hook écrit une ligne sur stderr et une entrée
d'étape `cli` dans le journal des erreurs de capture, que `sf status` compte. Un projet mis à jour vers cette version mais qui atteint un CLI plus ancien n'est pas contrôlé sur la forme d'une ligne,
et chaque appel qui atteint ce CLI coûte le CLI complet : mettez-le à jour (`sf status` le dit).

**Les limites, dites franchement.** Le hook est un garde-corps contre le chemin ordinaire que les refus enseignaient, pas une frontière de sécurité.

- Il lit la commande que l'agent a écrite. Un contournement écrit dans un script qui est ensuite lancé, construit par une variable (`pol${x}icy`) ou décodé à l'exécution n'est pas vu : les guillemets,
  les barres obliques inverses et les chaînes ANSI-C sont lus, pas les expansions. `update-status` annonce toujours chaque échappatoire qu'il honore sur le ticket, et `workflow-cli.sh`,
  `github-pr-cli.sh` et `github-projects-cli.sh` refusent eux-mêmes une échappatoire, `--skip-local-ci` et `ready-pr` quand ils s'exécutent dans un worktree délégué.
- Il couvre l'outil Bash (et PowerShell). Un outil MCP GitHub qui ajoute un label n'est pas couvert.
- Claude Code lit ses réglages au démarrage d'une session : une session déjà en cours garde ses anciens hooks. Un développeur peut désactiver les hooks (`disableAllHooks`).
- Codex n'exécute un hook de projet que lorsque la couche `.codex/` et le texte du hook sont approuvés. `sf update` dit quand il a ajouté le hook : relisez-le et approuvez-le avec `/hooks`. Un
  sous-agent Codex ne porte pas d'identifiant d'agent : les règles réservées aux agents délégués s'y appliquent à un appel dans un chemin de worktree reconnu.
- Il lit le texte de l'appel, pas ce qu'un script fait une fois lancé : `node script.js` est une commande simple quel que soit le contenu du script, et un programme qui en enveloppe un autre que
  l'analyseur ne connaît pas (`find … -exec sh -c '…' \;`, `ssh hôte 'a && b'`) n'est pas examiné. `sf ci queue run -- <commande>` n'en fait pas partie : la commande qu'il lance est lue comme une
  commande à part entière, avec [chaque règle ci-dessus](#ce-que-la-file-lance-est-lu-aussi).
- Un push qui réécrit une ligne est lu dans ses mots : [les limites de la règle](#une-ligne-reecrite-a-la-main) (un force posé dans la configuration du dépôt ou dans un alias d'un fichier de
  configuration, une option qu'une variable développe, un programme qu'un autre programme lance, l'API de la forge) sont dites là où elle est décrite.
- `sf status` rapporte l'état sur la ligne `routing:` pour chaque agent déclaré, en nommant le CLI qu'atteint le hook quand celui-ci ne sait pas l'exécuter (`guard enforced`, `guard declared`,
  `guard hook declared but the CLI it reaches (…) cannot run sf agents guard`, `guard hook missing`, `guard not enforced`, et `guard unavailable (<raison>)` pour un outil dont le profil ne déclare
  aucun hook, comme Kimi Code) et en finissant par le mode (`shell shape: refuse`, ou `warn`, ou `off`), et la précondition `guardHook` **échoue** quand ce CLI ne sait pas exécuter le hook, et avertit
  quand il est antérieur au projet ou quand le hook manque ou est périmé (voir [`sf status`](./sf-status.md#le-hook-de-garde)).

## Notes de plateforme

La suite de tests couvre le CLI et les workflows shell générés sous macOS et Linux. Sous Windows, préférez WSL pour retrouver le même environnement. Les commandes Windows natives peuvent fonctionner,
mais la recherche des extensions d'exécutables reste `not-checked` ; utilisez `sf agents doctor` comme indice borné et vérifiez l'hôte réellement choisi.
