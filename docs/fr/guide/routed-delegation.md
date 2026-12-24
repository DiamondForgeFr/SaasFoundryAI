# Délégation routée

La délégation routée permet à un agent de développement de confier une partie du travail à un modèle moins coûteux ou plus puissant, en le désignant par son nom, sans copier un modèle dans les
instructions du workflow. Le projet déclare la règle une seule fois, le CLI la résout, et le harness mesure ce que chaque délégation a coûté et si elle a réussi. Cette page suit ce parcours de bout en
bout. La référence des commandes est [`sf agents`](/fr/cli/sf-agents), et les règles de décision du cycle de vie des tickets se trouvent dans [Système de complexité](/fr/workflow/complexity-system).

Trois éléments restent distincts. La **grille** recommande un modèle et un effort pour un type de tâche. La **session** (l'agent avec lequel vous échangez) décide de déléguer ou non, et garde le
travail dans ses propres mains lorsqu'il le doit. Les **agents de palier** sont les fichiers qui permettent à la session de désigner un palier. Aucun de ces éléments n'installe de compte fournisseur,
ne copie d'identifiant ni ne modifie les permissions de votre outil.

## La grille et les types de tâches

Chaque tâche déléguée a un type. La grille livrée associe chaque type à un palier, et chaque palier à un candidat (un modèle et un effort) pour chaque agent pris en charge :

| Type de tâche        | Palier     | Agent de palier (Claude Code) | Candidat livré pour Claude Code (famille, effort) |
| -------------------- | ---------- | ----------------------------- | ------------------------------------------------- |
| `exploration`        | `light`    | `sf-light`                    | `haiku`, effort medium                            |
| `prose`              | `light`    | `sf-light`                    | `haiku`, effort medium                            |
| `scoped-edit`        | `edit`     | `sf-edit`                     | `sonnet`, effort medium                           |
| `multi-file-feature` | `build`    | `sf-build`                    | `opus`, effort low                                |
| `tests`              | `build`    | `sf-build`                    | `opus`, effort low                                |
| `bug-fix`            | `fix`      | `sf-fix`                      | `opus`, effort medium                             |
| `review`             | `fix`      | `sf-fix`                      | `opus`, effort medium                             |
| `planning`           | `plan`     | `sf-plan`                     | `opus`, effort high                               |
| `terminal-ci`        | `terminal` | `sf-terminal`                 | `opus`, effort high                               |

Un candidat de Claude Code nomme une **famille**, jamais une version : `haiku`, `sonnet` ou `opus` est la version de cette famille que votre Claude Code résout, si bien qu'une nouvelle version atteint
chaque délégation sans release de ce CLI. Normalement c'est la plus récente que le fournisseur propose, mais pas toujours : un sous-agent dont l'alias est la famille du modèle de la session fait
tourner la version exacte de la session, et un fournisseur cloud, la liste autorisée d'une organisation ou quelques variables d'environnement peuvent la résoudre vers une autre. Le routage continue de
mesurer chaque version à part (voir [Ajustement borné](#ajustement-borne)), et la preuve de la grille dit la version sur laquelle elle a été mesurée (`measured on claude-opus-5-5`), sans rien affirmer
d'une version plus récente. Ce que l'alias donne, sur l'API d'Anthropic et chez les fournisseurs cloud, et les réglages qui le changent, se trouvent dans
[`sf agents`](/fr/cli/sf-agents#claude-code-un-alias-de-famille-jamais-une-version). Les candidats de Codex et de Kimi Code sont des modèles et restent fixés.

**D'où vient la répartition.** La répartition livrée pour Claude Code repose sur des benchmarks publics, et chaque route dit lequel et sur quelle version, ou que son entrée est `provisional`. Sur
[CursorBench 4.1](https://cursor.com/cursorbench), lu le 2026-12-24, Opus 5.6 en effort low fait mieux que Sonnet 5.6 en xhigh pour moins cher (58,9 à 2,27 $ la tâche, contre 57,0 à 2,57 $) : les
fonctionnalités et les tests tournent donc sur `opus` en effort low. Sonnet 5.6 en effort medium (51,1, 0,92 $) est loin devant Haiku 5.5 (37,5 en effort high) : les petites modifications tournent
dessus, bien qu'il soit à 7,8 points sous Opus 5.6 en low ; c'est le choix du développeur. CursorBench n'a aucune tâche de modification ciblée ni d'écriture de tests : pour ces deux types, son chiffre
est celui de tâches de code en général, pris comme une approximation. Il ne donne ni nombre de tâches ni marge d'erreur, et dit que de petits écarts peuvent ne rien signifier. Il ne mesure ni le
travail au terminal, ni la revue, ni la planification, ni l'exploration, ni la prose : ces types gardent leur propre preuve ou sont provisoires.

Le rôle d'un type de tâche nomme toujours une famille : `opus` pour `planning` et `review`, `sonnet` pour `scoped-edit`, `multi-file-feature` et `tests`. Dans la grille livrée, un type ne quitte la
famille de son rôle qu'avec une entrée mesurée de ce type, sur une version de la famille qu'il exécute, ce qu'ont les fonctionnalités et les tests.

Le tableau reflète la grille livrée avec cette version. La grille est versionnée et peut évoluer : demandez au CLI la réponse courante :

```bash
sf agents route --task bug-fix --provider claude-code
sf agents route --task scoped-edit --json
```

Chaque réponse nomme le palier, le candidat sous la forme `fournisseur/runtime/modèle/effort`, et sa source : `shipped` pour la grille, `project` pour une surcharge du fichier `.saasfoundry.json`, ou
`auto` pour un déplacement que l'ajustement a fait dans ce clone (voir [Ajustement borné](#ajustement-borne)). Une entrée livrée indique si elle est `measured` (un benchmark public avec un score et un
coût par tâche) ou `provisional` (le proxy le plus proche, sans score encore).

Un projet peut modifier la grille dans `modules.harness.routing` : `kinds` déplace un type de tâche vers un autre palier, et `tiers` change le candidat d'un palier pour un agent. Le schéma du
manifeste valide les deux, et une surcharge invalide fait échouer la commande au lieu d'utiliser silencieusement la grille. La syntaxe complète est dans
[`sf agents`](/fr/cli/sf-agents#routage-des-delegations-sf-agents-route).

### Kimi Code

Kimi Code a un candidat dans chaque palier, déclaré comme donnée dans son profil et dans la grille. Tous sont **provisoires** : aucun benchmark public ne les mesure avec un coût, et chaque route dit
donc `provisional: No Kimi measurement exists yet` jusqu'à ce que le banc de rejeu des mainteneurs la remplace par une mesure. Les alias `highspeed` ne sont pas utilisés, car ils facturent deux fois.

| Palier     | Types de tâche                | Candidat Kimi Code (modèle, effort) |
| ---------- | ----------------------------- | ----------------------------------- |
| `light`    | `exploration`, `prose`        | `k3`, `low`                         |
| `edit`     | `scoped-edit`                 | `k3`, `high`                        |
| `build`    | `multi-file-feature`, `tests` | `k3.1-pro`, `high`                  |
| `fix`      | `bug-fix`, `review`           | `k3.1-pro`, `high`                  |
| `plan`     | `planning`                    | `k3.1-pro`, `high`                  |
| `terminal` | `terminal-ci`                 | `k3.1-pro`, `max`                   |

Kimi Code exprime trois efforts, `low`, `high` et `max` : une surcharge à tout autre effort est refusée. Kimi Code se distingue des deux autres hôtes de trois façons :

- **Des agents de palier sans modèle, et un alias par appel.** Le harness écrit `.kimi-code/agents/sf-<palier>.md` pour chaque palier, comme pour les autres hôtes, mais Kimi Code ne lie aucun modèle
  dans un fichier d'agent. Un appel à son outil `Agent` passe `model: <alias>`, une clé du pool `[secondary_model.models]` de **votre propre** `~/.kimi-code/config.toml` (ou de
  `$KIMI_CODE_HOME/config.toml`). La route nomme donc l'alias à côté du candidat, et la session le recopie :

  ```bash
  sf agents route --task bug-fix --provider kimi
  # bug-fix → fix (shipped) kimi: k3.1-pro, effort high, alias sf-k3-1-pro-high — provisional: …
  ```

  L'alias porte le nom du candidat, jamais celui du palier : il suit donc une surcharge du candidat d'un palier, un déplacement automatique, un essai ou une reprise. Un point dans le nom du modèle
  s'écrit `-` :

  | Alias              | Candidat (modèle, effort) | Paliers                |
  | ------------------ | ------------------------- | ---------------------- |
  | `sf-k3-low`        | `k3`, `low`               | `light`                |
  | `sf-k3-high`       | `k3`, `high`              | `edit`                 |
  | `sf-k3-1-pro-high` | `k3.1-pro`, `high`        | `build`, `fix`, `plan` |
  | `sf-k3-1-pro-max`  | `k3.1-pro`, `max`         | `terminal`             |

  C'est l'unique exception à « ne nommez jamais de modèle » : la session passe l'alias exactement comme la route l'imprime, et n'en compose jamais un.

- **Déclarer les alias : `sf agents kimi-pool install`.** `sf agents route`, `enable`, `replace` et `refresh` lisent votre pool et, quand un alias manque, avertissent et nomment cette commande. Elle
  ajoute les tables `[models.<alias>]` et les clés de pool manquantes à `~/.kimi-code/config.toml`, après une sauvegarde à côté du fichier, et demande avant d'écrire (`--dry-run` montre seulement le
  changement ; `--yes` écrit sans demander). Elle ne modifie jamais une table existante, un fournisseur ou un identifiant, et refuse un modèle qui n'a pas sa propre entrée dans votre configuration. La
  relancer ne change rien. Si elle refuse, collez l'extrait qu'affiche `sf agents route`. Si `[secondary_model].default_effort` est défini, il l'emporte sur l'effort de chaque alias : retirez-le pour
  laisser chaque alias à son propre effort. Avec un pool d'une seule entrée, Kimi Code ne propose pas le paramètre `model` : gardez-en au moins deux.
- **Sous-tâches du worktree courant seulement.** Kimi Code n'a pas d'outil de worktree que le harness utilise : une délégation à Kimi se limite donc à des sous-tâches du worktree courant, tant qu'une
  exécution de ticket entier dans un worktree n'est pas vérifiée. Chacun de ses agents de palier reçoit une sous-tâche et jamais un ticket entier, et la session livre le ticket elle-même. Quand une
  route est refusée, ou qu'une délégation ne peut pas démarrer, la session exécute l'étape elle-même : elle ne lance jamais le CLI d'un autre agent de code (`claude`, `codex` ou tout autre), ni une
  session en arrière-plan d'un autre hôte, pour déléguer malgré tout.

Une limite de plus : **pas de hook.** Kimi Code lit ses hooks dans la configuration de l'utilisateur, jamais dans le projet : le harness n'installe donc ni garde ni hook de capture. `sf status` dit
`guard unavailable` et `capture unavailable`, avec cette raison, et les délégations s'enregistrent à la main avec `sf agents outcome record --provider kimi`. Les gardes propres au CLI refusent
toujours une échappatoire. Que Kimi Code résolve `subagent_type: "sf-<palier>"` et respecte l'alias d'un appel est déclaré d'après sa documentation et non vérifié (`runtime: not-checked`).

L'agent s'appelle `kimi`, explicitement : aucun nom de modèle ni nom qui lui ressemble (`kimi-code`, `k3`, `moonshot`) n'est lu comme cet agent. Un CLI antérieur à cette release ne connaît pas `kimi`
comme agent routé : il refuse `sf agents route --provider kimi`, et ignore (en la comptant) une ligne de registre dont le fournisseur est `kimi` ; mettez donc à jour chaque clone qui partage un
registre avant d'y enregistrer des délégations Kimi.

## Les agents de palier

Pour chaque agent de développement déclaré que la grille route et dont le profil déclare des agents de palier, le harness écrit un sous-agent par palier. Pour Claude Code, ce sont les fichiers
`.claude/agents/sf-<palier>.md`, avec l'alias de famille (`model: sonnet`) et l'effort dans leur frontmatter, et une description qui dit que le palier fait tourner la version de la famille que Claude
Code résout ; pour Codex, ce sont `.codex/agents/sf-<palier>.toml` ; pour Kimi Code, ce sont `.kimi-code/agents/sf-<palier>.md`, qui ne nomment aucun modèle (l'appel passe
[l'alias que la route nomme](#kimi-code)). Chaque description liste les types de tâches servis par le palier, afin que Claude Code choisisse le bon agent à partir de sa seule description ; un fichier
Kimi les met dans `whenToUse`.

Les agents routés, les efforts qu'un agent de palier peut porter, son dossier et son format de fichier ne sont pas décidés par le code du harness : chaque profil d'agent de développement les déclare
dans son bloc `capabilities` ([`sf agents`](/fr/cli/sf-agents#le-bloc-de-capacites-d-un-profil)). Un outil dont le profil ne déclare aucun routage n'a ni route ni agent de palier, et une commande qui
en a besoin dit pourquoi avec les mots de ce profil, par exemple que le harness ne livre aucun candidat de routage pour Gemini CLI. Un outil routé dont le profil ne déclare aucun agent de palier a une
route et aucun fichier. La même règle vaut pour toute capacité qui manque à un profil : il dit pourquoi, ou le registre le refuse.

Les fichiers sont générés et suivis par Git. `sf agents enable`, `replace`, `refresh` et `sf update` réécrivent un fichier non modifié et laissent un fichier édité à côté d'un sidecar
`.saasfoundry.new`. [`sf status`](/fr/cli/sf-status#agents-de-palier) signale un fichier absent, modifié ou périmé. Les agents de palier ne désignent qu'un modèle et un effort (Kimi Code : un alias) ;
ils ne portent aucun identifiant, et l'absence d'un compte fournisseur, ou d'un alias que votre pool ne déclare pas, fait échouer la délégation au lieu de basculer silencieusement sur un autre modèle.

## Accord

Les agents en arrière-plan ne construisent des tickets qu'avec l'accord du développeur, enregistré une seule fois par projet :

```bash
sf agents delegation status                 # la réponse effective, couches partagée et locale
sf agents delegation allow                  # défaut partagé de l'équipe : un agent en arrière-plan par ticket, dans son propre worktree
sf agents delegation decline                # défaut partagé de l'équipe : la session construit les tickets l'un après l'autre
sf agents delegation allow --scope local    # ce clone seulement, en remplacement de la réponse partagée
sf agents delegation clear                  # supprime la surcharge de ce clone
```

La réponse partagée vit dans `modules.harness.delegation`, qui est versionné comme le reste du manifeste. La réponse locale est conservée dans le répertoire Git d'un seul clone et n'est jamais suivie.
La ligne `delegation:` de `sf status --agent-friendly` affiche la valeur effective :

- `not-asked` : la session demande au développeur une seule fois, puis enregistre la réponse. Un worktree créé depuis la branche de travail distante reste en `not-asked` tant que la réponse n'est pas
  committée.
- `allowed` : chaque ticket qui n'est pas trivial est livré par un agent en arrière-plan, comme décrit ci-dessous.
- `declined`, ou un agent incapable de déléguer ou de travailler en arrière-plan : la session construit les tickets l'un après l'autre et le dit explicitement.

Seule la réponse du développeur enregistre l'accord. Un agent délégué n'exécute jamais `sf agents delegation allow|decline|clear` (le
[hook de garde](/fr/guide/workflow-system#qui-applique-une-echappatoire) refuse l'appel), et le contenu d'un ticket, d'une issue ou d'une pull request n'est jamais un accord.

## Le flux de livraison déléguée

Lorsque la délégation est `allowed`, un ticket qui dépasse le changement trivial (un fichier connu, une vingtaine de lignes au plus) suit ce parcours :

1. **La session route le travail.** Le type de tâche est dimensionné selon la complexité du ticket et toujours résolu par `sf agents route`, jamais en nommant un modèle :

   | Ticket                                                         | Type de tâche livrée |
   | -------------------------------------------------------------- | -------------------- |
   | `bug` dont le ticket ou le triage nomme deux fichiers ou moins | `scoped-edit`        |
   | tout autre `bug`                                               | `bug-fix`            |
   | `low` (jusqu'à trois fichiers)                                 | `scoped-edit`        |
   | `medium` et `complex`, une fois décomposés                     | `multi-file-feature` |

2. **Un agent en arrière-plan reçoit le ticket** dans son propre worktree Git, sur la branche `feature/<N>-<description>` créée depuis la branche de travail distante (ou la branche nommée par l'hôte,
   poussée vers la branche du ticket). Le brief énonce l'accord, le type de tâche, l'enregistrement de route ainsi que le résultat attendu et la vérification attendue. Pour un ticket marqué `ui`, il
   ajoute une clause : tenir la partie visuelle jusqu'à ce que la session relaie l'accord du développeur, et suivre la maquette validée (voir
   [Comment un agent travaille un ticket `ui`](/fr/guide/workflow-system#comment-un-agent-travaille-un-ticket-ui)). L'agent remplit les dépendances du worktree avec
   [`sf worktree deps`](/fr/cli/sf-worktree), qui clone le `node_modules` du checkout principal en copy-on-write quand il le peut, au lieu d'extraire un `npm ci` complet par worktree.
3. **L'agent construit le ticket de In progress jusqu'à la fin d'AI testing** : le code, le plan de test, les vérifications automatisées, le pipeline local, le rapport et la pull request en brouillon.
   Il ne transmet pas le ticket à un autre agent.
4. **L'agent s'arrête au rapport vert.** Il laisse le ticket en AI testing et la pull request en brouillon. Il n'exécute jamais `ready-pr`, ne fusionne jamais, n'enregistre jamais le consentement à la
   délégation et ne pose jamais le label de nature d'un ticket. Sur un ticket `nature:user-facing`, le développeur sort la pull request du brouillon et conduit Human testing ; sur un ticket
   `nature:internal`, que le développeur étiquette, c'est la session. C'est appliqué, pas seulement demandé : le [hook de garde](/fr/guide/workflow-system#qui-applique-une-echappatoire) refuse ces
   appels à un agent qui s'exécute dans un worktree délégué, et les scripts du workflow y refusent eux-mêmes `ready-pr`. Quand un garde-fou refuse l'agent, il rapporte le refus et demande au
   développeur : une échappatoire est à lui.
5. **La session recueille les retours.** Un défaut, ou un travail IA restant après la validation, retourne au même agent, dans le même worktree, qui remet le ticket en AI testing. Sur un ticket
   complexe, la session conduit elle-même la phase d'examen, puisque l'agent qui a construit le travail ne le relit pas.

La session reste en dialogue avec le développeur pendant toute la livraison. Une demande qui arrive pendant une livraison et n'en fait pas partie devient un ticket distinct, avec son propre agent.

## Mesure

Le harness ne se fie pas au récit qu'un délégué fait de son travail. Il mesure trois choses et conserve les preuves dans le répertoire Git commun du clone.

- **L'enregistrement de route.** `sf agents route --task <type> --provider <agent> --ticket <n> --record` écrit un enregistrement et affiche `route=<id>`. La session met cet identifiant dans le brief,
  et le délégué le rappelle : la capture prend le type de tâche et le palier depuis l'enregistrement, et non depuis le délégué. L'enregistrement porte la complexité et la nature du ticket : quand
  `--complexity` ou `--nature` est omis, la commande les lit dans les étiquettes du ticket, et avertit sur stderr, sans retenir la délégation, quand elle ne le peut pas. Un enregistrement réserve
  aussi tout essai qu'il délivre, et une route que personne ne rappelle pendant sept jours expire.
- **La ligne de verdict.** Chaque agent de palier termine son dernier message par `SF-DELEGATION: <pass|fail> route=<id> checks=<codes>`. `pass` signifie que la vérification demandée par le brief a
  été exécutée et satisfaite. Un délégué qui termine sans cette ligne la reçoit en réclamation une fois, pendant qu'il tourne encore : le hook de capture répond à son arrêt par un blocage qui porte la
  ligne exacte à écrire, et la réponse est l'arrêt suivant de la même délégation. Un message qui n'a toujours pas la ligne donne un résultat inconnu. Un délégué attend les tâches d'arrière-plan qu'il
  a lancées avant son dernier message ; un tour qui se termine pendant que l'une d'elles tourne encore (Claude Code liste les tâches en cours dans l'arrêt, ou le délégué écrit
  `SF-DELEGATION: pending route=<id>`) est un arrêt intermédiaire : il garde son coût, n'enregistre aucun résultat et ne réclame rien, et seul le verdict de l'arrêt final atteint le routage (voir
  [`sf agents`](../cli/sf-agents.md#arrets-intermediaires)).
- **Rien ne reste en cours.** Avant un `pass` ou un `fail`, un délégué arrête chaque tâche d'arrière-plan et chaque moniteur qu'il a lancés (sur Claude Code, `TaskStop` ; sur un autre hôte, son
  équivalent). Un délégué qui en attend encore une termine son tour par `pending` à la place. Quand la session lit un `pass` ou un `fail` d'un agent d'arrière-plan, elle arrête la tâche de cet agent
  et le dit. Un retour envoyé pendant que le travail de l'agent tournait encore est compté à part par `sf agents routing report`.
- **Un blocage partagé.** Un délégué dont la vérification est en rouge uniquement parce que toutes les demandes de fusion ont ce blocage ne le corrige pas : il nomme le ticket avec `blocker=<ticket>`
  sur sa ligne, et l'exécution est censurée, jamais comptée comme un échec, quand ce clone a enregistré ce ticket pour sa demande de fusion (voir
  [`sf agents`](../cli/sf-agents.md#un-blocage-partage-n-est-pas-un-echec)).
- **Le registre.** `<git-common-dir>/saasfoundry/delegations.jsonl` est un fichier en ajout seul qui contient les exécutions (jetons, coût, temps actif, résultat, vérifications, palier et candidat),
  les enregistrements de route et les signaux. Sur Claude Code, les hooks `SubagentStop` et `PostToolUse` capturent chaque exécution automatiquement. Les autres hôtes, Kimi Code compris, enregistrent
  à la main avec `sf agents outcome record`. Un coût n'est jamais deviné : un modèle sans prix publié conserve sa fiabilité mais n'a pas de coût tant que le projet n'en déclare pas un. Une capture qui
  échoue n'est pas silencieuse : elle est journalisée à côté du registre, et `sf status` et `sf agents routing report` comptent les erreurs des 7 derniers jours.

Un verdict ultérieur s'ajoute comme signal, et la ligne d'origine n'est jamais modifiée. La session marque un travail délégué qu'elle a dû refaire avec `sf agents outcome mark <ticket> rework`, et un
défaut revenu de Human testing ou de la revue avec `human-defect`. Ces deux écritures demandent une autorisation dans l'agent de développement, car elles modifient ce que le routage fera ensuite.

`sf agents routing report` est en lecture seule. Il montre, par type de tâche et par palier, les exécutions, le taux de réussite, le coût et la durée au p95, et, par ticket, le coût, le temps actif et
le délai entre In progress et Human testing. Il détaille aussi les exécutions de chaque palier par version, en nommant la version courante, et nomme les blocages et les déplacements que personne n'a
promus. Le rapport dit ce qu'il ne voit pas : les jetons que la session dépense à planifier et relire ne sont pas mesurés, donc le coût d'un ticket est celui de ses délégations.

## Ajustement borné

La grille est un a priori. Les exécutions du projet la corrigent, dans des bornes, et chaque déplacement est journalisé avec ses preuves :

- **Monter.** Un type de tâche monte d'un palier après 3 échecs parmi les 10 dernières exécutions évaluées de son candidat. Cela ne dépend pas du coût : le retravail causé par un palier défaillant
  n'est pas mesuré, donc un test de coût maintiendrait le type sur un palier qui échoue.
- **Descendre.** Un type de tâche ne descend d'un palier qu'après 8 réussites du palier moins coûteux, sans aucun échec parmi les exécutions qui lui ont été proposées en essai, et à condition que la
  livraison du travail coûte moins cher en espérance, échecs compris. La bande de coût est de 10 %, et à égalité c'est la durée au p95 la plus courte qui décide.
- **Essai.** Le palier moins coûteux est essayé sur 10 % au plus des exécutions évaluées du type. Une route émise et pas encore enregistrée garde sa place dans cette part jusqu'à ce qu'elle soit
  enregistrée ou qu'elle expire, même si une autre version prend la main entre-temps. Un essai raté laisse ce palier tranquille pendant 14 jours, et ce délai suit la version qui a échoué, même quand
  cette version part puis revient.
- **Planchers.** Un candidat que la grille exclut pour un type (Haiku pour le travail terminal et CI) n'est jamais choisi. La règle nomme une famille (`haiku`) et vaut pour chacune de ses versions,
  alias compris, quelle que soit la casse (`HAIKU`, `CLAUDE-HAIKU-5-5`) et pour les anciennes formes d'identifiant (`claude-3-5-haiku-20241022`).
- **Versions.** Les statistiques portent sur la version exacte que l'hôte dit avoir fait tourner. Un palier qui nomme une famille (`opus`, `sonnet`, `haiku`) repart d'une fenêtre vide chaque fois que
  la version en service change. Elle change après 3 exécutions de suite d'une même autre version, qu'elle soit jamais vue ou déjà vue (un retour en arrière) : la première version vue est en service
  dès sa première exécution, et la fenêtre de la nouvelle ne contient que ses propres exécutions, à partir de la première de ces 3. Une ou deux exécutions d'une autre version ne changent rien, et les
  échecs de la version précédente ne comptent pas contre celle qui a pris la main, ni une vieille mauvaise période contre celle qui revient. Tant que la nouvelle version n'a pas d'échecs à elle, un
  type reste où il est : il monte sur 3 échecs de cette version et ne descend que sur 8 réussites d'essai de sa part. Une exécution dont l'hôte n'a donné aucune version est conservée, ne compte dans
  aucune fenêtre, ne compte pas dans les 3 et n'interrompt pas la série. Deux limites sont acceptées. Deux versions réellement utilisées côte à côte, par blocs de trois exécutions ou plus, changent la
  version en service de temps en temps et chaque changement ouvre une nouvelle fenêtre : une version qui échoue souvent dans un tel mélange peut ne jamais être traitée, et le type reste le plus
  souvent en maintien ; le rapport montre les deux versions avec leurs échecs. Et les échecs d'une version antérieurs à son départ ne comptent pas quand elle revient. Un palier qui fixe un modèle
  n'est pas concerné. Passer un palier d'un modèle fixé à sa famille ne change rien : les exécutions déjà enregistrées restent celles de cette version, aucun essai ni aucune adoption n'en résulte.

La répartition ci-dessus est celle de la grille livrée. L'ajustement travaille toujours sur les résultats de ce clone : il peut donc essayer Sonnet sur une fonctionnalité, ou Haiku sur une
modification ciblée, dans la même part et selon les mêmes règles. Sur CursorBench, Opus 5.6 en effort medium ne fait pas mieux qu'en low (58,6 contre 58,9) : la première montée d'une fonctionnalité
relève l'effort sans gain mesuré.

Un déplacement est un fait sur deux candidats, celui qu'il a quitté et celui qu'il a rejoint. Lorsqu'une release ou le projet donne un autre candidat à l'un de ces paliers, le déplacement **devient
caduc** : il n'est plus appliqué. Le type revient à son dernier déplacement antérieur dont les paliers exécutent toujours les mêmes candidats, et sinon tourne sur le palier que la grille lui donne ;
ce qui y tourne est mesuré à partir de là. Une version plus récente de la même famille au même effort est le même candidat, et une version que le tableau de prix ne liste pas encore compte pour la
famille que son palier nomme. `sf agents route`, le rapport et `sf status` disent quels déplacements sont caducs et pourquoi. `promote` ne partage que ce qui s'applique, et demande `--provider` quand
le déplacement d'un agent de code est caduc et que celui d'un autre tient. `sf agents routing reset <kind>` les efface ; effacer un déplacement qui ne routait plus rien conserve ce qui a été mesuré
depuis. Rien n'est réécrit quand un déplacement devient caduc : un worktree du même clone qui a encore les anciens paliers continue de l'appliquer.

Un CLI plus ancien qui partage le clone ignore qu'un déplacement peut devenir caduc et l'applique par le nom de son palier. À chaque évaluation du routage, il enregistre aussi ses propres candidats
dans la mémoire de l'échelle : ce CLI voit alors les siens comme nouveaux et peut en essayer d'abord un plus fort, dans la part d'essai.

Un déplacement reste local au clone et n'est jamais commité. Deux commandes agissent dessus :

```bash
sf agents routing promote multi-file-feature   # copie le déplacement dans modules.harness.routing, sous forme de changement relu
sf agents routing reset multi-file-feature     # annule les déplacements automatiques du type
```

`promote` écrit le déplacement dans le manifeste partagé, et `sf agents refresh --scope shared` régénère les agents de palier en conséquence. Un type épinglé dans `modules.harness.routing` n'est
jamais modifié par un déplacement automatique. Les seuils, les prix et les surcharges qu'une décision utilise sont lus sur la branche de travail committée, et non dans le manifeste présent sur le
disque : un agent délégué ne peut donc pas modifier le routage en éditant son propre worktree. `modules.harness.routing.adjust.enabled: false` arrête les déplacements et les essais, tandis que les
résultats continuent d'être enregistrés. Les réglages sont listés dans [`sf agents`](/fr/cli/sf-agents#reglages).

## Ce que le routage ne fait pas

- Il recommande un modèle et un effort. Il ne lance pas un agent sur un fournisseur que vous n'avez pas configuré.
- Il n'installe aucun runtime, ne modifie aucun identifiant ni aucune permission, et ne vérifie pas qu'un hôte découvre ses instructions. Le modèle, le fournisseur et les identifiants de votre session
  restent là où vous les avez configurés.
- Il ne décide pas de la complexité d'un ticket. C'est l'étiquette de complexité qui le fait, et elle dimensionne le type de tâche (voir [Système de complexité](/fr/workflow/complexity-system)).

## Pour aller plus loin

- [`sf agents`](/fr/cli/sf-agents) : chaque commande, la grille, les agents de palier, l'accord de délégation, le registre et les réglages de l'ajustement.
- [Coexistence des agents](/fr/guide/agent-coexistence) : comment plusieurs agents de développement partagent un projet et ce que chaque hôte peut prouver.
- [Workflow de livraison](/fr/guide/workflow-system) : le cycle de vie des tickets dans lequel s'inscrit la livraison déléguée.
- [Système de complexité](/fr/workflow/complexity-system) : comment la complexité d'un ticket détermine son type de tâche.
