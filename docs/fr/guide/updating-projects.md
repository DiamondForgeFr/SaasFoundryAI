# Mettre les projets à jour

`sf update` maintient un projet généré plusieurs semaines ou mois auparavant synchronisé avec les évolutions de SaaSFoundryAI. Il propage les nouveaux modèles, scripts et ensembles de skills sans
écraser les changements apportés à votre code.

Cette page explique ce que `sf update` fait, ce qu’il ne touche pas et comment résoudre les conflits.

## Ce que fait réellement `sf update`

La commande regroupe trois flux indépendants :

1. **Mise à jour des modèles** — détecte une version du CLI plus récente que celle du manifeste `.saasfoundry.json` et propage les évolutions du scaffold, par exemple un skill, une configuration
   NestJS ou un correctif de sécurité.
2. **Ajout de modules** — ajoute les modules absents lors de la génération : e-mail, stockage, analytics ou skills optionnels. Ce flux s’exécute indépendamment de la version.
3. **Transition de capacité gérée** — ajoute la stack technique ou le harness de collaboration manquant pour amener un projet géré éligible au profil `full`.

Tous les flux partent du manifeste et de la classification canonique des capacités, jamais d’une déduction à partir de `modules.harness` seul. Un projet **multirepo** issu de la release vérifiée
`saasfoundry-cli@1.0.0-beta` peut d’abord créer ce manifeste par le flux explicite d’adoption ci-dessous. La bêta publiée désactivait le monorepo : il n’existe donc aucune disposition monorepo bêta
authentique à adopter. Les autres projets sans manifeste sont refusés.

Deux autres choses se produisent à chaque exécution, quel que soit le résultat du contrôle de version. Les **migrations de modules** en attente amènent un harness installé à la disposition actuelle,
et `.claude/settings.json` est **maintenu à jour** : les hooks de capture des délégations et les règles de permission y sont fusionnés, vos clés, hooks et règles restent, et un fichier qui ne peut pas
être fusionné sur place (un lien, un texte qui n'est pas du JSON) reçoit une proposition `.saasfoundry.new` au lieu d'une modification. `sf agents refresh` n'est plus nécessaire après une mise à jour
pour cela. Voir [Capture des délégations et permissions](/fr/cli/sf-update#capture-des-delegations-et-permissions-harness-v5).

Il en va de même pour la **déclaration du contrôle des dépendances** : quand le contrôle du harness est installé, `sf update` l'enregistre dans `security.scan` du manifeste et dans `ci.security` d'un
`.molten/project.json` existant, et n'écrase jamais une déclaration différente sans demander. Voir [Déclarer le contrôle](/fr/cli/sf-update#declarer-le-controle).

## Adopter un projet antérieur au manifeste

L’adoption d’un projet historique est séparée de la mise à jour des modèles et de l’ajout de modules. Elle ne prend en charge que la sortie multirepo de la release publiée
`saasfoundry-cli@1.0.0-beta`, épinglée par intégrité. Elle ne suppose pas qu’un dépôt NestJS/React arbitraire vient de SaaSFoundryAI et n’accepte aucune reconstruction synthétique en monorepo.
Commencez par une inspection en lecture seule propre à la release :

```bash
sf update --adopt-legacy --dry-run --json \
  --project-name my-app \
  --main-branch main
```

Le rapport compare l’inventaire historique complet API/Web à la release npm épinglée, exige les signatures critiques et une correspondance d’au moins 90 % des fichiers éligibles, classe les autres
fichiers personnalisés comme appartenant à l’utilisateur et retourne une `fingerprint`. Cette empreinte couvre chaque fichier inspecté, y compris ceux de l’utilisateur : toute modification entre
l’aperçu et l’application invalide le plan. Appliquez uniquement ce plan revu :

```bash
sf update --adopt-legacy \
  --project-name my-app \
  --main-branch main \
  --adopt-plan <fingerprint>
```

La commande crée seulement `.saasfoundry.json`. Elle ne remplace jamais un manifeste existant et refuse les chemins historiques manquants, une correspondance insuffisante, une signature critique
modifiée, les liens et liens physiques, fichiers spéciaux, collisions de casse ou une autre empreinte. Lancez ensuite `sf update --dry-run --json` pour examiner les modèles et modules. Les options
d’adoption ne se combinent pas aux options de module, workflow, stack, SRS ou identifiants : adoptez d’abord, mettez à jour ensuite.

Le manifeste adopté indique qu’un premier rafraîchissement reste à effectuer, même si les textes de version historique et actuelle coïncident. Ce marqueur n’est effacé qu’après un rafraîchissement
sans conflit non résolu.

## Promouvoir un projet géré vers le profil complet

Commencez par l’état canonique, puis prévisualisez la transition :

```bash
sf status --json --no-network
sf update --target-profile full --dry-run --json
```

- Un projet `harness` planifie une stack technique. Le mode interactif collecte topologie et choix techniques puis explique le futur profil `full` avant une confirmation unique.
- Un projet `stack` ajoute le harness de collaboration. `sf update --add-modules harness` reste compatible et mène au même résultat.
- Un projet `full` est déjà complet : la demande ne change rien.
- Une projection enfant multirepo délègue la transition technique au projet coordinateur racine.
- Un projet `unknown` ou `inconsistent` reste inchangé jusqu’à l’application de la remédiation indiquée.

Le plan de stack est atomique. Un fichier non géré sur un chemin généré, un lien dangereux, un fichier spécial, une collision de casse ou un conflit fichier/répertoire bloque toute la transition.
`replace`, `force` et les fichiers `.saasfoundry.new` ne contournent pas cette barrière d’adoption initiale. Le rapport JSON bloqué indique `"mutated": false`, liste les chemins et fournit une
remédiation exécutable.

Les fichiers préexistants identiques octet par octet restent la propriété de l’utilisateur et sont inscrits dans `unmanagedPaths` ; les mises à jour et ajouts futurs ne les absorbent pas. Les
commandes SaaSFoundry se coordonnent au moyen d’un verrou projet. Évitez qu’un autre outil local renomme ou remplace des chemins pendant l’application.

### Projet géré, produit externe ou POC ?

- **Projet harness géré sans produit sur les chemins candidats :** prévisualisez `sf update --target-profile full`.
- **Dépôt externe dont l’application existante reste le produit :** conservez le profil `harness`. La transition ne fusionne pas une application, ses dépendances, sa base ou ses données d’exécution
  dans la stack générée.
- **POC jetable à reconstruire :** utilisez le flux d’admission POC et de préservation approuvé, déplacez l’expérimentation sous `POC/`, puis créez un projet `full` propre à côté. Ne lancez jamais
  `sf new --profile full` dans le dossier du POC.

La transition v1 fonctionne sous macOS, Linux et Windows via WSL. L’exécution Windows native est rejetée avant toute modification.

## Fusion à trois sources

SaaSFoundryAI traite la mise à jour des modèles comme une fusion à trois sources :

| Entrée      | Définition                                                      | Source                              |
| ----------- | --------------------------------------------------------------- | ----------------------------------- |
| **base**    | Hash de chaque fichier tel que généré par l’ancienne version    | `.saasfoundry.json` → `fileHashes`  |
| **current** | Hash actuel du fichier dans le projet                           | Calculé par `sf update`             |
| **target**  | Hash du fichier que le nouveau CLI générerait pour ce manifeste | Régénéré dans un dossier temporaire |

Pour chaque fichier :

| Condition                                     | Action       | Résultat                                                               |
| --------------------------------------------- | ------------ | ---------------------------------------------------------------------- |
| `base == target`                              | **noop**     | Le modèle n’a pas changé.                                              |
| `base != target` et `current == base`         | **update**   | Le modèle a évolué et le fichier est intact : application automatique. |
| `base != target` et `current != base, target` | **conflict** | Le modèle et l’utilisateur ont modifié le fichier.                     |
| `!base` et `target` et `!current`             | **add**      | Nouveau fichier du modèle absent du projet : copie.                    |
| `!base` et `target` et `current != target`    | **conflict** | Un fichier utilisateur occupe déjà le chemin.                          |
| `base` et `!target` et `current == base`      | **remove**   | Le modèle a retiré un fichier intact : suppression, listée.            |

Le manifeste n'enregistre pas toutes les réponses que `sf new` a écrites dans les fichiers : la cible est donc générée avec des valeurs relues dans le projet. La description et les URL de dépôt
viennent de chaque `package.json` ; l'expéditeur MailerSend, du workflow de déploiement (puis du `.env.test` et du `.env` de l'API) ; les identifiants de la base Docker et le bucket Docker, de
`docker-compose.dev-services.yml` (puis du `.env` de l'API). Un modèle inchangé ne produit donc ni mise à jour ni conflit. Jusqu'à la 1.1.0, `sf update` générait l'expéditeur avec des valeurs fictives
(`noreply@example.com`, `App`) et enregistrait ce rendu comme base. Sur un tel projet, un workflow qui porte encore ces valeurs retrouve son expéditeur à partir du `.env.test` ou du `.env`, et un
workflow que vous avez modifié n'est pas signalé en conflit.

Cette fusion est volontairement prudente :

- les modifications utilisateur ne sont jamais écrasées silencieusement ;
- un nouveau fichier ne remplace jamais un fichier utilisateur de même nom ;
- seul un fichier obsolète intact est supprimé : un fichier que le nouveau CLI ne génère plus est supprimé quand son contenu correspond encore à ce que SaaSFoundryAI a généré, et le plan, le rapport
  du dry-run et le résumé le listent ; un fichier que vous avez modifié n'est jamais supprimé et vous appartient. Un fichier de configuration obsolète n'est pas inerte — un `postcss.config.js`
  Tailwind 3 conservé casse le build dès qu'`autoprefixer` quitte les dépendances — c'est pourquoi il n'est pas conservé.

## Stratégies de conflit

`--conflict-strategy` propose trois comportements :

| Stratégie             | Comportement                                                                         | Usage                                                    |
| --------------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `save-new` par défaut | Écrit la nouvelle version dans `<file>.saasfoundry.new` et laisse l’original intact. | Valeur sûre pour une fusion manuelle.                    |
| `keep`                | Conserve le fichier sans sidecar ni diff.                                            | Lorsque les modifications locales font autorité.         |
| `replace`             | Écrase le fichier avec le modèle. **Destructif.**                                    | Uniquement pour réinitialiser volontairement un fichier. |

::: warning `replace` est destructif

La stratégie `replace` écrit directement le modèle sur votre fichier. Il n’existe ni `.bak` ni annulation : vos changements sont perdus. Utilisez-la uniquement dans un contexte scripté, après avoir
committé.

:::

## Prévisualiser avant d’appliquer

`--dry-run --json` retourne un objet JSON versionné sans toucher au projet ni à une ressource externe :

```bash
sf update --dry-run --json --add-modules email
```

Les diagnostics destinés à l’humain vont sur stderr ; stdout reste analysable. Exemple de transition de profil :

```json
{
  "version": 1,
  "mutated": false,
  "profileTransition": {
    "targetProfile": "full",
    "currentCapabilities": {
      "technicalStack": "absent",
      "collaborationHarness": "managed",
      "effectiveProfile": "harness"
    },
    "status": "ready",
    "plan": {
      "version": 1,
      "mutated": false,
      "topology": "monorepo",
      "canApply": true
    }
  }
}
```

En CI, `sf update --dry-run --json > report.json` permet d’exposer les changements à venir avant leur arrivée sur la branche de travail.

Le rapport liste chaque fichier que la vraie mise à jour écrit : les rafraîchissements des templates et du harness (`templateUpdate`, `harnessRefresh`), les instructions d’agent (`agentInstructions` :
la région générée d’`AGENTS.md`, `.claude/rules/`, `.agents/skills/`, les agents de palier et `.codex/hooks.json`), `.claude/settings.json` (`harnessSettings`), `.codex/config.toml`
(`codexInstructionLimit`) et le manifeste (`manifestWrites`, qui liste aussi un `.molten/project.json` dont le `ci.security` serait écrit). Voir
[`sf update`](../cli/sf-update.md#chaque-fichier-que-la-mise-a-jour-ecrit).

## Ajouter des modules après génération

Les modules ignorés pendant `sf new` restent disponibles :

```bash
# Interactive
sf update

# Scripted
sf update --non-interactive \
  --add-modules email,storage \
  --mailersend-api-key $MAILERSEND_KEY \
  --s3-setup docker
```

`--add-modules` accepte une liste séparée par des virgules :

- `email` — e-mail transactionnel MailerSend, avec une boîte Mailpit locale pour le développement (`ports.mail`, `MAIL_CATCHER_URL`) ; un projet généré avant la boîte la reçoit de `sf update`, voir
  [Projets créés avant le capteur d'emails](/fr/modules/email#projets-crees-avant-le-capteur-d-emails) ;
- `storage` — stockage objet compatible S3, via MinIO Docker ou identifiants externes ;
- `analytics` — analytics Umami auto-hébergés ;
- `pwa` — application installable, icônes, manifeste et service worker ;
- `harness` — skills et processus de collaboration, avec `--workflow solo|saasfoundry|none` en script ;
- `srs` — spécifications logicielles, avec Notion comme backend actuel ; Confluence et `local-markdown` sont prévus ;
- `sf-skill-context7`, `sf-skill-atlassian`, `sf-skill-notion`, `sf-skill-figma` — skills d’outils optionnels.

Les modules de stack sont préparés dans un dossier isolé avant toute modification. Si `keep` ou `save-new` laisse une collision, SaaSFoundry maintient le module absent du manifeste et n’installe pas
ses dépendances. Résolvez les chemins ou relancez volontairement avec `replace`, puis exécutez à nouveau `sf update` ; les fichiers déjà appliqués sont détectés et ne sont pas dupliqués.

Chaque module possède ses options d’identifiants. Consultez la référence [`sf update`](/fr/cli/sf-update).

## Activer le SRS sur un projet existant

Le [module SRS](/fr/modules/srs) fournit un système de spécifications avec Notion comme backend v1 :

Pour une installation automatisée, chargez `SF_UPDATE_NOTION_API_TOKEN` dans l'environnement du shell depuis votre gestionnaire de secrets. Ne placez pas le jeton dans la commande ni dans une
conversation avec l'assistant.

```bash
# Interactive
sf update

# Scripted
sf update --non-interactive \
  --add-modules srs \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/your-workspace/SRS-root-abc123"
```

L’installateur :

1. installe `sf-srs` sous `.claude/skills/sf-srs/` avec modèles, scripts, dispatcher et les fichiers `reference/` que `SKILL.md` désigne ;
2. installe `sf-tool-notion` s’il manque ;
3. crée la page racine Epic dans Notion via `adapter.init()` — la page parente doit être partagée avec l’intégration ;
4. écrit `tools.srs.*` dans `.saasfoundry.json`.

### Importer des notes existantes une seule fois

```bash
sf update --non-interactive \
  --add-modules srs \
  --srs-backend notion \
  --srs-parent-page-input "https://www.notion.so/your-workspace/SRS-root" \
  --srs-ingest-enable \
  --srs-ingest-parent-input "https://www.notion.so/your-workspace/Legacy-notes"
```

Cette commande définit temporairement `tools.srs.pendingIngestion`. À la prochaine session d’un agent de développement configuré, le skill `sf-srs` guide le choix des pages historiques à transformer
en spécifications Epic/FR structurées, puis efface le marqueur lorsque `srs-cli.sh write` réussit.

Consultez le [parcours SRS complet](/fr/srs/walkthrough).

## Recette de mise à niveau

```bash
# 1. Vérifier l'arbre et créer une branche de sauvegarde
git status
git checkout -b backup/pre-sf-update
git checkout -

# 2. Mettre le CLI à niveau
npm install -g saasfoundryai-cli@latest

# 3. Prévisualiser
sf update --dry-run --json

# 4. Appliquer avec les conflits dans des sidecars
sf update --accept-template-updates

# 5. Examiner les sidecars
git status
find . -name "*.saasfoundry.new"

# 6. Fusionner chacun manuellement, puis le supprimer
rm **/*.saasfoundry.new

# 7. Si la mise à jour a changé des versions épinglées sans résoudre le lockfile
rm -rf node_modules package-lock.json && npm install
npm ls @nestjs/common @nestjs/core react react-dom @types/react @types/react-dom @prisma/client prisma --all
# ...et qu'elle a déplacé la version de Prisma : régénérer le client que l'API versionne (multirepo : depuis l'app API)
cd apps/api && npx prisma generate && cd -
# ...et qu'elle a changé le codegen du client API (monorepo) : régénérer le client que codegen:check compare
npm run codegen

# 8. Relancer les tests et committer
npm test
git add -A && git commit -m "chore: sf update $(sf --version)"
```

`.saasfoundry.json` est réécrit à la fin de chaque mise à jour appliquée, conflits compris ; la prochaine exécution part donc d’une nouvelle `base`. Un fichier en conflit prend pour nouvelle `base` la
version du modèle qui lui a été proposée : fusionner (ou écarter) le sidecar `.saasfoundry.new` suffit à le résoudre, la prochaine exécution sur les mêmes modèles ne signale rien, et seule une
évolution ultérieure du modèle de ce fichier provoque un nouveau conflit.

## Suivre les release candidates (le canal `next`)

Avant une release publique, ses release candidates (`X.Y.Z-N`, la première de la 1.6.0 étant `1.6.0-1`) sont publiées sur npm sous le dist-tag `next`, jamais sous `latest`. Passer un projet sur l'une
d'elles suit le chemin de mise à jour habituel, avec un autre tag :

```bash
npm install -D saasfoundryai-cli@next    # ou : npm install -g saasfoundryai-cli@next
sf update --dry-run --json
sf update --accept-template-updates
```

`sf update` n'a besoin d'aucune autre modification : il compare la version du manifeste à celle du CLI, et enregistre la version de la candidate quand il s'applique. `sf status` indique ensuite le
canal que suit le CLI, sur sa ligne `cli` (`cli: 1.6.0-1 (package, next channel)`) et comme `cli.release.channel` avec `--json`. Quand le réseau peut servir (pas sous `--no-network`, donc pas dans le
rapport de début de session), sa vérification `cliRelease` lit aussi les dist-tags du registre npm public et signale qu'une candidate plus récente est sortie, ou que la release publique de cette
version l'est. Elle n'installe rien : changer de version est votre décision.

**Ce qu'une candidate garantit.** Elle a été coupée depuis sa branche `rc-X.Y.Z`, elle a passé le parcours de tests exhaustif sur son propre tag, et elle a été publiée depuis la CI après l'approbation
d'un mainteneur, avec provenance. Les migrations qu'elle livre sont figées comme celles d'une release : une candidate suivante ou la release publique n'en réécrit aucune. Elle ne promet pas que tous
les tickets de la milestone y sont, ni qu'une candidate suivante se comporte comme elle : une candidate est un aperçu, pas une release supportée.

**Quitter le canal.** Une fois la release publique sortie, `sf status` le dit. Installez-la et mettez à jour de nouveau :

```bash
npm install -D saasfoundryai-cli@latest    # ou : npm install -g saasfoundryai-cli@latest
sf update
```

`next` reste sur la dernière candidate après la release publique : seul `sf status` vous le dit. Revenir à une version publique plus ancienne que la candidate qui a mis le projet à jour en dernier
n'est pas pris en charge : la vérification `cliVersion` signale que le CLI est plus ancien que le projet. `npm install -D saasfoundryai-cli@next` enregistre une plage avec accent circonflexe comme
`^1.6.0-1`, que `npm update` déplace vers la `1.6.0` publique, et d'ici là vers les candidates suivantes de la 1.6.0.

## Ce que `sf update` ne fait pas

- Il ne lance pas `npm install` ou `prisma generate` à votre place, à une exception près. Les ajouts de modules peuvent installer leurs dépendances. Une mise à jour de modèles qui change des versions
  épinglées dans un `package.json` résolu par un `package-lock.json` propose, en exécution interactive, de résoudre ce lockfile de nouveau, puis signale les frameworks installés deux fois ; avec
  `--non-interactive`, elle affiche la commande à la place. Un simple `npm install` garderait les anciennes versions à côté des nouvelles (voir
  [Versions épinglées et lockfile](/fr/cli/sf-update#versions-epinglees-et-lockfile)). Quand cette mise à jour déplace la version de Prisma de l'API, la résolution que vous acceptez est suivie de
  `npx prisma generate` dans l'API, et le client versionné porte la nouvelle version ; sans résolution (`--non-interactive`, réponse non, échec), la commande est affichée parmi les étapes (voir
  [Le client Prisma suit la version de Prisma](/fr/cli/sf-update#le-client-prisma-suit-la-version-de-prisma)). Pour tout autre changement du schéma Prisma, lancez `prisma generate` vous-même après
  avoir relu le diff. Le client API qu'un monorepo versionne suit la même règle : quand la mise à jour déplace la version d'orval ou de prettier, ou réécrit `orval.config.ts` ou le mutator,
  `npm run codegen` est lancé après la résolution (aussitôt si aucune version n'a bougé), ou affiché parmi les étapes, pour que le `codegen:check` du projet accepte le premier commit (voir
  [Le client API suit son codegen](/fr/cli/sf-update#le-client-api-suit-son-codegen)).
- Il ne migre pas la base. Les évolutions Prisma sont seulement propagées comme fichiers ; exécutez séparément `npx prisma db push` ou `npm run db:setup:dev`, ce dernier reconstruisant et repeuplant
  la base de manière destructive.
- Il ne touche pas à l’historique Git et ne crée aucun commit. L’arbre reste modifié pour votre revue.
- Il ne met pas de lui-même les packages npm installés à niveau. `package.json` suit la même fusion ; `package-lock.json` n'est pas un modèle et n'est résolu de nouveau que si vous l'acceptez
  (ci-dessus).

## Dépannage

### « before hash tracking »

Les premières versions n’enregistraient pas `fileHashes`. La mise à jour des modèles est alors ignorée et seul l’ajout de modules fonctionne. Pour réactiver le suivi, régénérez dans un dossier
temporaire avec les mêmes options, copiez le bloc `fileHashes`, puis committez-le.

### Tous les fichiers sont en conflit

Un formateur global lancé après génération a probablement modifié tous les hashes. Sur une branche propre, utilisez `replace` si vous êtes certain que les changements sont uniquement de mise en forme,
ou régénérez les hashes depuis un `sf new` temporaire avec les mêmes options.

### Le nouveau CLI a retiré un fichier intact

`sf update` ne supprime un fichier de modèle obsolète que si son contenu correspond encore à ce que SaaSFoundryAI a généré, et le liste dans le résumé. Si vous en avez encore besoin, restaurez-le
depuis git et committez-le comme le vôtre :

```bash
git checkout HEAD -- path/to/removed-file.ts
```

### Mon CLAUDE.md a disparu

Depuis le harness v4, `AGENTS.md` est le fichier d'instructions que lisent tous les agents, Claude Code compris. `sf update` a déplacé chaque section de `CLAUDE.md` dans `AGENTS.md` avant de le
supprimer, et a gardé toute copie modifiée d'une section générée sous **Kept from CLAUDE.md for review**. Comparez avec `git show HEAD:CLAUDE.md` ;
[le déplacement](/fr/cli/sf-update#claude-md-passe-dans-agents-md-harness-v4) indique ce qui va où. Si votre propre `AGENTS.md` existait déjà, cherchez plutôt `AGENTS.md.saasfoundry.new` : `CLAUDE.md`
reste jusqu'à ce que vous le fusionniez. Une section déplacée qui citait un `CLAUDE.md` supprimé par le déplacement (`apps/api/CLAUDE.md`, une ligne d'arborescence) cite maintenant l'`AGENTS.md`
voisin. La version 1.1.0 a laissé ces références telles quelles : `sf status` les liste sous `instructionReferences`, et vous faites pointer chacune vers l'`AGENTS.md` qui a remplacé le fichier.

### Où sont les tests de fusion ?

- `src/__tests__/integration/commands/update.spec.ts`
- `src/__tests__/integration/commands/update.non-interactive.spec.ts`
- `src/__tests__/e2e/update-command.spec.ts`

Ils couvrent l’aperçu, les stratégies de conflit, l’ajout de modules et le mode non interactif.

## Voir aussi

- [Référence CLI `sf update`](/fr/cli/sf-update)
- [Système de modules](/fr/guide/module-system)
- [Structure d’un projet](/fr/guide/project-structure)
