# sf tools

Gérez plusieurs comptes d'accès aux services externes — Atlassian, Notion et Figma — utilisés par les skills avancées des agents de code.

## Utilisation

```bash
sf tools [subcommand] [options]
```

## Options

| Option                 | Description                                         | Valeur par défaut |
| ---------------------- | --------------------------------------------------- | ----------------- |
| `list`                 | Afficher tous les outils et leur nombre de comptes  | -                 |
| `accounts <tool>`      | Lister les comptes d'un outil                       | -                 |
| `add <tool> <account>` | Ajouter un compte à un outil                        | -                 |
| `use <tool> <account>` | Choisir le compte de l'outil pour le projet courant | -                 |
| `current`              | Afficher les comptes utilisés par le projet courant | -                 |

## Exemples

```bash
# Lister tous les outils disponibles
sf tools list
```

```bash
# Ajouter un compte Atlassian
sf tools add atlassian my-account
```

```bash
# Utiliser un compte précis dans le projet courant
sf tools use atlassian my-account
```

```bash
# Afficher les comptes du projet courant
sf tools current
```

## Ce qu'écrit `add`

L'entrée est `~/.claude/credentials/<tool>/<account>.env`, une ligne `NOM=valeur` par information, lisible par vous seul (mode 0600).

Pour `atlassian`, le nom du compte est un libellé de lettres, chiffres, `-` et `_` (un e-mail est refusé). `add` demande votre e-mail, le jeton API (masqué), son type et votre site, puis lit le cloud
id sur le site : `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, `ATLASSIAN_TOKEN_KIND` (`scoped` ou `classic`), `ATLASSIAN_SITE` et `ATLASSIAN_CLOUD_ID`.

Une entrée Atlassian, Notion ou Figma écrite par une version antérieure porte d'autres noms (`ATLASSIANAPITOKEN`, `NOTIONAPITOKEN`, `FIGMAAPITOKEN`) et un mode plus large, et aucun lecteur ne la
comprend : supprimez le fichier et relancez `add`.

`sf tools use jira <account>` enregistre un compte `atlassian` comme celui que lit l'adaptateur Jira ([Se connecter à Jira](/fr/skills/tool-skills#se-connecter-a-jira)).

## Voir aussi

- [Commandes du CLI](/fr/cli/sf-new)
- [Démarrage rapide](/fr/getting-started/quick-start)
