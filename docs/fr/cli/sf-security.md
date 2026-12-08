# sf security

Déclarez le contrôle de sécurité des dépendances du projet là où les outils le lisent.

Le harness installe un contrôle dans chaque projet qu'il gère (voir [Sécurité des dépendances](/fr/guide/dependency-security)). `sf security` enregistre quel check est ce contrôle et où est son
rapport, dans `.saasfoundry.json` (`security.scan`) et, quand le dépôt en a un, dans `.molten/project.json` (`ci.security`, la déclaration que lit MoltenTerm). Un outil qui lit l'un ou l'autre suit le
contrôle sans vous poser de question.

`sf new` et chaque `sf update` le font déjà. `sf security declare` est la commande qui résout ce qu'ils n'ont fait que signaler.

Un projet a un seul contrôle de dépendances. Quand il lance déjà le sien, `sf security scan` enregistre s'il le garde ou s'il utilise celui du harness (voir
[Un projet qui a déjà un contrôle](/fr/guide/dependency-security#un-projet-qui-a-deja-un-controle)).

## Utilisation

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
sf security scan keep [--remove <chemin>...] [--molten <choix>] [--non-interactive] [--dry-run] [--json]
sf security scan replace [--remove <chemin>...] [--molten <choix>] [--non-interactive] [--dry-run] [--json]
sf security scan status [--json]
sf security scan clear [--json]
```

Exécutez la commande depuis la racine du projet, c'est-à-dire le dossier qui contient `.saasfoundry.json`.

## `sf security declare`

| Option              | Description                                                                                                          | Valeur par défaut |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `--molten <choix>`  | Que faire quand `.molten/project.json` déclare un autre contrôle : `replace`, `adopt` ou `leave`. Rien n'est demandé | -                 |
| `--non-interactive` | Ne jamais poser de question : une différence est signalée et rien n'est écrit                                        | -                 |
| `--dry-run`         | Indiquer ce qui serait écrit, ne rien écrire                                                                         | -                 |
| `--json`            | Afficher un document JSON (implique `--non-interactive`)                                                             | -                 |

Ce qu'elle fait, dépôt par dépôt (la racine du projet, ou chaque dépôt d'un multirepo) :

| Situation                                                                | Résultat                                                                                                        |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Le contrôle du harness n'est pas installé et le manifeste n'en a aucun   | Rien n'est déclaré                                                                                              |
| Le contrôle est installé, `.saasfoundry.json` n'a pas de `security.scan` | `security.scan` est enregistré                                                                                  |
| `.saasfoundry.json` a déjà un `security.scan`                            | Il n'est jamais écrasé : c'est la déclaration à laquelle `.molten/project.json` est ramené                      |
| Il n'y a pas de `.molten/project.json`                                   | Rien de plus : la CLI ne le crée jamais                                                                         |
| `.molten/project.json` n'a pas de `ci.security`                          | Il est ajouté. Le reste du fichier reste identique octet pour octet, et le résultat est relu avant d'être écrit |
| `.molten/project.json` déclare le même contrôle                          | Rien n'est écrit. La casse, les espaces et l'ordre des checks ne comptent pas comme une différence              |
| `.molten/project.json` déclare un autre contrôle                         | Les deux sont montrées et vous choisissez, voir ci-dessous                                                      |
| Le fichier est illisible, ou c'est un lien                               | Il n'est pas touché, et la commande sort avec le code 1                                                         |
| La déclaration est de celles que MoltenTerm refuserait                   | `.molten/project.json` n'est pas écrit, et les problèmes sont listés                                            |

### Un autre contrôle dans `.molten/project.json`

| Choix     | Effet                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `replace` | `.molten/project.json` prend la déclaration du projet. Seul `ci.security` est réécrit                                      |
| `adopt`   | `.saasfoundry.json` enregistre la déclaration du fichier ; le fichier n'est pas touché. Refusé si MoltenTerm la refuserait |
| `leave`   | Les deux restent comme ils sont. Le manifeste garde la déclaration du harness ; la question est reposée la fois suivante   |

Sans `--molten`, la commande pose la question. Avec `--non-interactive`, `--json` ou `--dry-run`, elle n'en pose jamais : elle n'écrit rien et affiche les deux déclarations. Le choix vous revient : un
agent ne le fait pas à votre place.

## `sf security status`

Affiche le contrôle déclaré et l'état de chaque `.molten/project.json` par rapport à lui (`same`, `differs`, pas de `ci.security`, absent, illisible). Elle lit les fichiers et ne lance jamais
`molten`. `--json` affiche la même chose sous forme de document.

## `sf security scan`

Un seul contrôle de dépendances par projet : enregistre la réponse du développeur, une fois, dans `.saasfoundry.json` sous `security.choice`
(`{ "scan": "harness" | "project", "decidedAt": "<date>" }`).

| Commande                   | Ce qu'elle fait                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sf security scan keep`    | Enregistre `project`. Le harness n'installe aucun contrôle, et le contrôle que le projet lance est déclaré là où les outils le lisent. Propose de retirer le contrôle du harness s'il est installé aussi |
| `sf security scan replace` | Enregistre `harness`. Ne retire que les workflows que vous nommez ou confirmez, et installe le contrôle du harness dès qu'aucun autre workflow n'en lance un                                             |
| `sf security scan status`  | Affiche le choix enregistré, les contrôles trouvés dans chaque dépôt et si le harness peut installer le sien. Lecture seule ; `--json` affiche la même chose sous forme de document                      |
| `sf security scan clear`   | Reprend le choix : le prochain `sf update` interactif redemande. N'installe et ne retire rien                                                                                                            |

`keep` et `replace` prennent les options ci-dessous. Relancer l'une avec la même réponse est sans effet : elle garde la date de la première réponse.

| Option              | Description                                                                                                                                                | Défaut |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `--remove <chemin>` | Retire ce fichier. Il doit être de ceux que la commande liste comme retirables ; à répéter pour plusieurs. Rien n'est retiré qui ne soit nommé ou confirmé | -      |
| `--molten <choix>`  | Que faire quand `.molten/project.json` déclare un autre contrôle que celui-ci : `replace`, `adopt` ou `leave`                                              | -      |
| `--non-interactive` | Ne jamais demander : seuls les fichiers nommés avec `--remove` sont retirés                                                                                | -      |
| `--dry-run`         | Rapporte ce qui serait enregistré et retiré, ne change rien                                                                                                | -      |
| `--json`            | Affiche un seul document JSON (implique `--non-interactive`)                                                                                               | -      |

Ce qui est retirable :

| Commande  | Retirable                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replace` | Un workflow dont **tous** les jobs lancent un scanner. Un job de contrôle dans un workflow qui fait autre chose est nommé, jamais modifié            |
| `keep`    | Les fichiers du contrôle propre du harness que la CLI a écrits et que vous n'avez pas modifiés. Un fichier modifié est laissé, et la commande le dit |

Sans `--remove`, une exécution interactive demande pour chaque fichier retirable, avec non par défaut. Une exécution scriptée (`--non-interactive`, `--json`) ne retire que les fichiers nommés avec
`--remove`, et un chemin qui n'est pas retirable est une erreur avant toute écriture.

### Qui la lance

Le choix est celui du développeur. Le harness met `sf security scan keep|replace|clear` et `sf security declare --molten replace|adopt|leave` dans les permissions qui demandent, et son hook de garde
les refuse à un agent à qui une tâche a été confiée : un agent délégué n'enregistre jamais le choix. `sf security status` et `sf security scan status` ne font que lire, et sont autorisées. Quand
`sf update` ou `sf status` signale un contrôle sans choix enregistré, l'agent demande une fois au développeur, puis lance la commande que le développeur choisit.

## La déclaration

```json
"security": {
  "scan": {
    "checks": ["Dependency security / Dependency security"],
    "report": { "artifact": "dependency-security-*", "file": "report.json", "format": "moltenterm" },
    "dependencyfiles": ["security/dependencies.json", "scripts/saasfoundry/dependency-*.cjs"]
  }
}
```

La forme est celle du `ci.security` de MoltenTerm. `report.format` vaut `moltenterm`, `govulncheck`, `npm-audit` ou `osv`. La commande vérifie une déclaration comme MoltenTerm le fait : elle n'écrit
donc jamais un bloc que MoltenTerm refuse.

## Exemples

```bash
# Qu'est-ce qui serait écrit ?
sf security declare --dry-run
```

```bash
# .molten/project.json dit autre chose : garder la déclaration du projet
sf security declare --molten replace
```

```bash
# ... ou prendre la déclaration du fichier comme celle du projet
sf security declare --molten adopt
```

```bash
# Le projet lance son propre contrôle : le garder, le harness n'en installe aucun
sf security scan keep
```

```bash
# Utiliser plutôt le contrôle du harness, et retirer le workflow où vivait le contrôle du projet
sf security scan replace --remove .github/workflows/audit.yml
```

```bash
# Que lance le projet, et le harness peut-il installer le sien ?
sf security scan status
```

## Voir aussi

- [Sécurité des dépendances](/fr/guide/dependency-security) — ce que le contrôle vérifie, où il est déclaré, et ce qui se passe quand le projet a déjà un contrôle
- [`sf status`](/fr/cli/sf-status) — affiche la ligne `dependency-scan`
- [`sf update`](/fr/cli/sf-update) — déclare le contrôle à chaque mise à jour, et demande une fois quand le projet en a déjà un
