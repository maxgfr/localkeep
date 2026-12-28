/** The panel's words. English is the source; what another language lacks shows in English. */
export const en = {
  title: "Backup and sync",
  off: "Off. Your data stays in this browser only: clearing it deletes everything.",
  lead: "Keep this app's data on a storage that belongs to you. It is encrypted here before it leaves; there is no server of ours.",
  haveCode: "I already set this up in another app or on another device",
  code: "Setup code",
  codeHint: "The whole text that “Copy the setup code” gave you.",
  useCode: "Use this code",
  where: "Where to keep the data",
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Codeberg, Gitea",
  s3: "S3",
  webdav: "WebDAV",
  disk: "Local folder",
  repo: "Private repository",
  repoHint: "owner/name. A public repository is refused, even though the file is encrypted.",
  token: "Access token",
  tokenHint:
    "A fine-grained token limited to this repository, with the “Contents: Read and write” permission and nothing else.",
  gitlabRepoHint:
    "owner/name, with its groups if any. Only a private project is accepted, even though the file is encrypted.",
  gitlabTokenHint:
    "With the “api” scope. A project access token opens this project only, where the plan has them; a personal one opens all of yours.",
  giteaTokenHint:
    "With “repository: Read and write” and nothing else, limited to this repository where the site offers it.",
  tokenLink: "Create a token on {kind} (new tab)",
  url: "Address",
  giteaUrlHint: "Codeberg, or any other Forgejo or Gitea.",
  webdavUrlHint:
    "The WebDAV address of an existing folder: Nextcloud, ownCloud, a NAS. Nextcloud shows it in the settings of Files.",
  username: "User name",
  password: "Password",
  passwordHint:
    "Make a password for this app only in the settings of the server, rather than the one of your account.",
  webdavCors:
    "The server must let {site} in and show it the ETag header (CORS). Most servers do not until they are told to.",
  diskChoose: "Choose the folder",
  diskNone: "None yet",
  diskHint:
    "On this device, or one that Google Drive, iCloud, Dropbox, OneDrive or a network drive brings to your other devices. The browser asks you to allow this site in.",
  diskSame: "Now choose the folder that holds the backup, “{name}” on the other device.",
  endpoint: "Endpoint",
  endpointHint: "AWS, Cloudflare R2, Backblaze B2, Scaleway, MinIO or any storage that speaks S3.",
  region: "Region",
  bucket: "Bucket",
  accessKeyId: "Access key ID",
  secretAccessKey: "Secret access key",
  s3Rights:
    "The key needs to read, write and list this bucket (GetObject, PutObject, ListBucket). DeleteObject only serves to remove a small test object.",
  cors: "The bucket must let this site in. Paste this into its CORS settings:",
  copyCors: "Copy the CORS settings",
  more: "More settings",
  folder: "Folder",
  folderHint: "Every app has its own file in it. “localkeep” when left as it is.",
  key: "Encryption key",
  keyHint:
    "First device: leave it empty, a key is made for you. Others: paste the key of the first.",
  showSecrets: "Show the secrets",
  save: "Save and sync",
  cancel: "Cancel",
  on: "Connected to {kind}",
  syncing: "Syncing…",
  last: "Last synced {when}",
  never: "Not synced yet",
  upToDate: "Up to date",
  partly: "Synced, except what is under “Not saved”",
  syncNow: "Sync now",
  auto: "Sync automatically",
  autoHint: "When the app opens or comes back, and shortly after a change.",
  autoHintQuiet: "When the app opens, and shortly after a change.",
  change: "Change the settings",
  unfinished: "The setup with {kind} was not finished.",
  unfinishedHint:
    "Your data may already be there, encrypted with a key that only this browser has. Finish the setup, then save the key.",
  finish: "Finish the setup",
  left: "Another key was in use before, with {kind}.",
  leftHint: "The backup left there opens with that key only, which this browser still has.",
  leftBack: "Use it again",
  giveUp: "Forget it and its key",
  suspendedHint:
    "It had already put its data in this app: until you finish it or forget it, nothing goes to {name}. If you forget it, that data stays here and goes there too.",
  suspendedAlone:
    "It had already put its data in this app: until you finish it or forget it, no other storage can be used. If you forget it, that data stays here and goes to the next one.",
  askEmpty:
    "This device has no data left, although it had some at the last sync. Bring everything back, or delete it from your storage and your other devices too?",
  askHere:
    "This sync would delete {n} items from this device, because they were deleted on another one.",
  askThere:
    "This sync would delete {n} items from your storage and your other devices, because they are no longer on this one.",
  askExamples: "For example: {labels}",
  askKeep: "Bring everything back",
  askRemove: "Delete them",
  keyTitle: "Encryption key",
  keyWarning:
    "Keep it somewhere safe: without it nobody can read your files, you included. It opens the files of every app set up with the same code.",
  showKey: "Show the key",
  hideKey: "Hide the key",
  copyKey: "Copy the key",
  saveKey: "Save the key as a file",
  setupTitle: "Another app or device",
  setupWarning:
    "This code holds your storage's credentials and the key: whoever has it can read and change your data. Keep it as you would a password.",
  copySetup: "Copy the setup code",
  copied: "Copied",
  copyFailed: "This browser does not let the page copy. Select the text and copy it yourself:",
  skippedTitle: "Not saved",
  skippedFile: "{label} ({size}): too large for this storage",
  skippedTotal: "{label} ({size}): no room left for this app on this storage",
  skippedMissing: "{label}: its content is not on the storage; a device that has it will send it",
  asideTitle: "Set aside",
  asideHint:
    "Changed on two devices at once. One version was kept; here is the other, to put back if need be.",
  restore: "Put back",
  restoreNamed: "Put back {label}, {when}",
  dismiss: "Dismiss",
  dismissNamed: "Dismiss {label}, {when}",
  restored: "Put back",
  copiesTitle: "Safety copies",
  copiesHint: "What a sync, an import or a restore replaced or deleted here. In this browser only.",
  copySync: "Before a sync",
  copyImport: "Before an import",
  copyRestore: "Before putting something back",
  copyItems: "{labels} ({n} in all)",
  fileTitle: "Backup file",
  passphrase: "Passphrase",
  passphraseHint: "Optional. The file is encrypted with it, and cannot be opened without.",
  passphraseNeeded:
    "At least 12 characters: several words taken at random are best. The file is encrypted with it, and cannot be opened without.",
  passphraseShort: "This passphrase is too short: at least 12 characters are needed.",
  export: "Export to a file",
  exported: "Backup file created — check your downloads",
  file: "File to import",
  importMode: "What to do with the data here",
  importMerge: "Add what is missing, merge the rest",
  importReplace: "Replace everything",
  import: "Import the file",
  importReplaceAsk:
    "Everything here is replaced by the content of the file. A safety copy is kept.",
  imported: "{added} added, {replaced} replaced, {removed} removed, {kept} left as they are here",
  importedPartly:
    "{added} added, {replaced} replaced, {removed} removed, {kept} left as they are here, {refused} left out: this version of the app cannot read them",
  chooseFile: "Choose a file first.",
  disconnect: "Disconnect",
  disconnectAsk:
    "This device forgets the credentials and the key. Copy the key first if you have it nowhere else.",
  disconnectStays:
    "The backup stays on your storage, in {name} ({app}.lk and {app}.parts): you can delete it there.",
  disconnected: "Disconnected",
  confirm: "Confirm",
  "invalid.repo": "Write the repository as owner/name.",
  "invalid.place": "Choose a folder first.",
  "invalid.folder": "Write a folder name, such as localkeep.",
  "invalid.endpoint": "Write an address that starts with https://.",
  "invalid.key": "This is not an encryption key: it has 43 characters.",
  "invalid.code": "This is not a whole setup code.",
  "invalid.required": "Fill this in, without spaces.",
  "error.offline": "This device is offline. The sync will start again by itself.",
  "error.network": "The storage did not answer. Try again later.",
  "error.cors":
    "The storage could not be reached. Its address may be wrong, or its CORS settings do not let this site in.",
  "error.auth": "The credentials were refused. The token or access key may have expired.",
  "error.forbidden":
    "These credentials do not allow reading and writing this file. Check their permissions.",
  "error.permission":
    "The browser no longer lets this site into the folder. Press “Sync now” and allow it, on every visit if it offers to.",
  "error.no-folders":
    "This backup is in a folder, which this browser does not let sites open. Use Chrome or Edge, or another storage.",
  "error.not-found":
    "Not found. Check the repository, bucket or folder, and that these credentials can see it.",
  "error.public": "This repository is public. Make it private or choose another one.",
  "error.no-version":
    "The storage does not say which version of the file it sent, so it will not be written over. Its CORS settings must expose the ETag header, or the X-Gitlab ones for a GitLab of your own.",
  "error.unsafe":
    "This storage writes over a file without checking its version: a device could erase another one's changes. Use a storage that supports conditional writes (If-Match).",
  "error.conflict": "Other devices were syncing at the same time. Try again.",
  "error.key":
    "The file there was encrypted with another key, or is damaged. It was left as it is. Paste the key of the device that made it.",
  "error.other-app": "This file belongs to another app. It was left as it is.",
  "error.version":
    "The file was written by a newer version of this app. Update or reload the app, then try again.",
  "error.kind":
    "This version of the app does not know that kind of storage. Update or reload the app, then try again. Nothing was changed.",
  "error.too-big": "The data is larger than this storage accepts in one file.",
  "error.quota": "Your storage is full.",
  "error.busy": "The storage asks to slow down. Try again in a few minutes.",
  "error.server": "The storage answered with an error. Try again later.",
  "error.moved":
    "The storage is at another address now, and nothing was sent there. If the repository was renamed, write its new name in the settings. For a bucket, check the endpoint and the region.",
  "error.data": "Some data could not be read or saved, so nothing was sent.",
  "error.local-full": "This browser has no room left. Nothing was changed.",
  "error.local":
    "This browser does not let the app store its settings or read them back. Nothing was changed.",
  "error.unfinished":
    "The setup with another storage is not finished, or too many are kept here. Finish or forget one first.",
  "error.unsupported":
    "This browser is too old to sync safely with two tabs open (Web Locks are missing), so sync stays off. Backup files work.",
  "error.passphrase": "Wrong or missing passphrase.",
  "error.courier": "The sync page of this app (localkeep.html) did not answer. Reload the app.",
  "error.invalid": "Something is missing or wrong in what was typed.",
  "error.stopped": "The sync was stopped.",
  "error.failed": "It did not work. Try again.",
};
export type Messages = { [K in keyof typeof en]: string };

const fr: Messages = {
  title: "Sauvegarde et synchronisation",
  off: "Désactivée. Vos données ne sont que dans ce navigateur : le vider efface tout.",
  lead: "Gardez les données de cette app sur un stockage qui vous appartient. Elles sont chiffrées ici avant de partir ; nous n’avons pas de serveur.",
  haveCode: "J’ai déjà fait ce réglage dans une autre app ou sur un autre appareil",
  code: "Code de configuration",
  codeHint: "Tout le texte donné par « Copier le code de configuration ».",
  useCode: "Utiliser ce code",
  where: "Où garder les données",
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Codeberg, Gitea",
  s3: "S3",
  webdav: "WebDAV",
  disk: "Dossier local",
  repo: "Dépôt privé",
  repoHint: "propriétaire/nom. Un dépôt public est refusé, même si le fichier est chiffré.",
  token: "Jeton d’accès",
  tokenHint:
    "Un jeton « fine-grained » limité à ce dépôt, avec la permission « Contents: Read and write » et rien d’autre.",
  gitlabRepoHint:
    "propriétaire/nom, avec ses groupes s’il en a. Seul un projet privé est accepté, même si le fichier est chiffré.",
  gitlabTokenHint:
    "Avec la portée « api ». Un jeton de projet n’ouvre que ce projet, si l’offre le permet ; un jeton personnel ouvre tous les vôtres.",
  giteaTokenHint:
    "Avec « repository : lecture et écriture » et rien d’autre, limité à ce dépôt si le site le propose.",
  tokenLink: "Créer un jeton sur {kind} (nouvel onglet)",
  url: "Adresse",
  giteaUrlHint: "Codeberg, ou tout autre Forgejo ou Gitea.",
  webdavUrlHint:
    "L’adresse WebDAV d’un dossier qui existe : Nextcloud, ownCloud, un NAS. Nextcloud la donne dans les réglages de Fichiers.",
  username: "Nom d’utilisateur",
  password: "Mot de passe",
  passwordHint:
    "Créez un mot de passe réservé à cette app dans les réglages du serveur, plutôt que celui de votre compte.",
  webdavCors:
    "Le serveur doit accepter {site} et lui montrer l’en-tête ETag (CORS). La plupart ne le font pas sans réglage.",
  diskChoose: "Choisir le dossier",
  diskNone: "Aucun pour l’instant",
  diskHint:
    "Sur cet appareil, ou un dossier que Google Drive, iCloud, Dropbox, OneDrive ou un disque réseau apporte à vos autres appareils. Le navigateur vous demande d’autoriser ce site.",
  diskSame: "Choisissez maintenant le dossier de la sauvegarde, « {name} » sur l’autre appareil.",
  endpoint: "Point d’accès (endpoint)",
  endpointHint: "AWS, Cloudflare R2, Backblaze B2, Scaleway, MinIO ou tout stockage compatible S3.",
  region: "Région",
  bucket: "Bucket",
  accessKeyId: "Identifiant de clé d’accès",
  secretAccessKey: "Clé d’accès secrète",
  s3Rights:
    "La clé doit pouvoir lire, écrire et lister ce bucket (GetObject, PutObject, ListBucket). DeleteObject ne sert qu’à retirer un petit objet d’essai.",
  cors: "Le bucket doit accepter ce site. Collez ceci dans ses réglages CORS :",
  copyCors: "Copier les réglages CORS",
  more: "Autres réglages",
  folder: "Dossier",
  folderHint: "Chaque app y a son propre fichier. « localkeep » si vous n’y touchez pas.",
  key: "Clé de chiffrement",
  keyHint:
    "Premier appareil : laissez vide, une clé est créée pour vous. Suivants : collez la clé du premier.",
  showSecrets: "Afficher les secrets",
  save: "Enregistrer et synchroniser",
  cancel: "Annuler",
  on: "Relié à {kind}",
  syncing: "Synchronisation…",
  last: "Dernière synchronisation {when}",
  never: "Pas encore synchronisé",
  upToDate: "À jour",
  partly: "Synchronisé, sauf ce qui figure sous « Non sauvegardé »",
  syncNow: "Synchroniser maintenant",
  auto: "Synchroniser automatiquement",
  autoHint: "Quand l’app s’ouvre ou revient au premier plan, et peu après une modification.",
  autoHintQuiet: "Quand l’app s’ouvre, et peu après une modification.",
  change: "Modifier les réglages",
  unfinished: "La connexion à {kind} n’a pas été terminée.",
  unfinishedHint:
    "Vos données y sont peut-être déjà, chiffrées avec une clé que seul ce navigateur possède. Terminez la connexion, puis enregistrez la clé.",
  finish: "Terminer la connexion",
  left: "Une autre clé servait avant, avec {kind}.",
  leftHint:
    "La sauvegarde laissée là-bas ne s’ouvre qu’avec cette clé, que ce navigateur a encore.",
  leftBack: "L’utiliser à nouveau",
  giveUp: "L’oublier avec sa clé",
  suspendedHint:
    "Elle avait déjà mis ses données dans cette app : tant que vous ne l’avez ni terminée ni oubliée, rien ne part vers {name}. Si vous l’oubliez, ces données restent ici et y partent aussi.",
  suspendedAlone:
    "Elle avait déjà mis ses données dans cette app : tant que vous ne l’avez ni terminée ni oubliée, aucun autre stockage ne peut servir. Si vous l’oubliez, ces données restent ici et partiront vers le suivant.",
  askEmpty:
    "Cet appareil n’a plus de données, alors qu’il en avait à la dernière synchronisation. Tout faire revenir, ou tout supprimer aussi de votre stockage et de vos autres appareils ?",
  askHere:
    "Cette synchronisation supprimerait {n} éléments de cet appareil, parce qu’ils ont été supprimés sur un autre.",
  askThere:
    "Cette synchronisation supprimerait {n} éléments de votre stockage et de vos autres appareils, parce qu’ils ne sont plus sur celui-ci.",
  askExamples: "Par exemple : {labels}",
  askKeep: "Tout faire revenir",
  askRemove: "Les supprimer",
  keyTitle: "Clé de chiffrement",
  keyWarning:
    "Gardez-la en lieu sûr : sans elle, personne ne peut lire vos fichiers, vous compris. Elle ouvre les fichiers de toutes les apps configurées avec le même code.",
  showKey: "Afficher la clé",
  hideKey: "Masquer la clé",
  copyKey: "Copier la clé",
  saveKey: "Enregistrer la clé dans un fichier",
  setupTitle: "Une autre app ou un autre appareil",
  setupWarning:
    "Ce code contient les identifiants de votre stockage et la clé : qui l’a peut lire et modifier vos données. Traitez-le comme un mot de passe.",
  copySetup: "Copier le code de configuration",
  copied: "Copié",
  copyFailed:
    "Ce navigateur ne laisse pas la page copier. Sélectionnez le texte et copiez-le vous-même :",
  skippedTitle: "Non sauvegardé",
  skippedFile: "{label} ({size}) : trop lourd pour ce stockage",
  skippedTotal: "{label} ({size}) : plus de place pour cette app sur ce stockage",
  skippedMissing: "{label} : son contenu n’est pas sur le stockage ; un appareil qui l’a l’enverra",
  asideTitle: "Mis de côté",
  asideHint:
    "Modifié sur deux appareils à la fois. Une version a été gardée ; voici l’autre, à remettre au besoin.",
  restore: "Remettre",
  restoreNamed: "Remettre {label}, {when}",
  dismiss: "Écarter",
  dismissNamed: "Écarter {label}, {when}",
  restored: "Remis en place",
  copiesTitle: "Copies de sécurité",
  copiesHint:
    "Ce qu’une synchronisation, un import ou une restauration a remplacé ou supprimé ici. Dans ce navigateur seulement.",
  copySync: "Avant une synchronisation",
  copyImport: "Avant un import",
  copyRestore: "Avant une remise en place",
  copyItems: "{labels} ({n} en tout)",
  fileTitle: "Fichier de sauvegarde",
  passphrase: "Phrase secrète",
  passphraseHint: "Facultative. Le fichier est chiffré avec elle, et ne s’ouvre pas sans.",
  passphraseNeeded:
    "Au moins 12 caractères : le mieux est plusieurs mots pris au hasard. Le fichier est chiffré avec elle, et ne s’ouvre pas sans.",
  passphraseShort: "Cette phrase secrète est trop courte : il faut au moins 12 caractères.",
  export: "Exporter dans un fichier",
  exported: "Fichier de sauvegarde créé : regardez dans vos téléchargements",
  file: "Fichier à importer",
  importMode: "Que faire des données présentes",
  importMerge: "Ajouter ce qui manque, fusionner le reste",
  importReplace: "Tout remplacer",
  import: "Importer le fichier",
  importReplaceAsk:
    "Tout ce qui est ici est remplacé par le contenu du fichier. Une copie de sécurité est gardée.",
  imported:
    "{added} ajoutés, {replaced} remplacés, {removed} supprimés, {kept} laissés tels qu’ici",
  importedPartly:
    "{added} ajoutés, {replaced} remplacés, {removed} supprimés, {kept} laissés tels qu’ici, {refused} laissés de côté : cette version de l’app ne sait pas les lire",
  chooseFile: "Choisissez d’abord un fichier.",
  disconnect: "Déconnecter",
  disconnectAsk:
    "Cet appareil oublie les identifiants et la clé. Copiez d’abord la clé si vous ne l’avez nulle part ailleurs.",
  disconnectStays:
    "La sauvegarde reste sur votre stockage, dans {name} ({app}.lk et {app}.parts) : vous pouvez la supprimer là-bas.",
  disconnected: "Déconnecté",
  confirm: "Confirmer",
  "invalid.repo": "Écrivez le dépôt sous la forme propriétaire/nom.",
  "invalid.place": "Choisissez d’abord un dossier.",
  "invalid.folder": "Écrivez un nom de dossier, par exemple localkeep.",
  "invalid.endpoint": "Écrivez une adresse qui commence par https://.",
  "invalid.key": "Ce n’est pas une clé de chiffrement : elle a 43 caractères.",
  "invalid.code": "Ce n’est pas un code de configuration entier.",
  "invalid.required": "À remplir, sans espace.",
  "error.offline": "Cet appareil est hors ligne. La synchronisation reprendra d’elle-même.",
  "error.network": "Le stockage n’a pas répondu. Réessayez plus tard.",
  "error.cors":
    "Le stockage est injoignable. Son adresse est peut-être fausse, ou ses réglages CORS n’acceptent pas ce site.",
  "error.auth": "Les identifiants ont été refusés. Le jeton ou la clé d’accès a peut-être expiré.",
  "error.forbidden":
    "Ces identifiants ne permettent pas de lire et d’écrire ce fichier. Vérifiez leurs permissions.",
  "error.permission":
    "Le navigateur ne laisse plus ce site entrer dans le dossier. Appuyez sur « Synchroniser maintenant » et autorisez-le, à chaque visite s’il le propose.",
  "error.no-folders":
    "Cette sauvegarde est dans un dossier, que ce navigateur ne laisse pas les sites ouvrir. Utilisez Chrome ou Edge, ou un autre stockage.",
  "error.not-found":
    "Introuvable. Vérifiez le dépôt, le bucket ou le dossier, et que ces identifiants y ont accès.",
  "error.public": "Ce dépôt est public. Rendez-le privé ou choisissez-en un autre.",
  "error.no-version":
    "Le stockage ne dit pas quelle version du fichier il a envoyée : il ne sera donc pas écrasé. Ses réglages CORS doivent exposer l’en-tête ETag, ou ceux en X-Gitlab pour votre propre GitLab.",
  "error.unsafe":
    "Ce stockage écrase un fichier sans vérifier sa version : un appareil pourrait effacer les modifications d’un autre. Prenez un stockage qui gère les écritures conditionnelles (If-Match).",
  "error.conflict": "D’autres appareils synchronisaient en même temps. Réessayez.",
  "error.key":
    "Le fichier présent a été chiffré avec une autre clé, ou est abîmé. Il est resté tel quel. Collez la clé de l’appareil qui l’a créé.",
  "error.other-app": "Ce fichier appartient à une autre app. Il est resté tel quel.",
  "error.version":
    "Le fichier vient d’une version plus récente de cette app. Mettez l’app à jour ou rechargez-la, puis réessayez.",
  "error.kind":
    "Cette version de l’app ne connaît pas ce type de stockage. Mettez l’app à jour ou rechargez-la, puis réessayez. Rien n’a été changé.",
  "error.too-big": "Les données dépassent ce que ce stockage accepte en un fichier.",
  "error.quota": "Votre stockage est plein.",
  "error.busy": "Le stockage demande de ralentir. Réessayez dans quelques minutes.",
  "error.server": "Le stockage a répondu par une erreur. Réessayez plus tard.",
  "error.moved":
    "Le stockage a changé d’adresse, et rien n’y a été envoyé. Si le dépôt a été renommé, écrivez son nouveau nom dans les réglages. Pour un bucket, vérifiez le point d’accès et la région.",
  "error.data": "Des données n’ont pas pu être lues ou sauvegardées : rien n’a été envoyé.",
  "error.local-full": "Ce navigateur n’a plus de place. Rien n’a été changé.",
  "error.local":
    "Ce navigateur ne laisse pas l’app garder ses réglages, ou les relire. Rien n’a été changé.",
  "error.unfinished":
    "La connexion à un autre stockage n’est pas terminée, ou il y en a trop ici. Terminez-en ou oubliez-en une d’abord.",
  "error.unsupported":
    "Ce navigateur est trop ancien pour synchroniser sans risque avec deux onglets ouverts (Web Locks absent) : la synchronisation reste désactivée. Les fichiers de sauvegarde fonctionnent.",
  "error.passphrase": "Phrase secrète fausse ou manquante.",
  "error.courier":
    "La page de synchronisation de cette app (localkeep.html) n’a pas répondu. Rechargez l’app.",
  "error.invalid": "Quelque chose manque ou est faux dans ce qui a été saisi.",
  "error.stopped": "La synchronisation a été arrêtée.",
  "error.failed": "Cela n’a pas marché. Réessayez.",
};

const languages: Record<string, Partial<Messages>> = { en, fr };

/** Adds a language, or changes some of its words. */
export function registerMessages(lang: string, messages: Partial<Messages>): void {
  const code = lang.toLowerCase();
  languages[code] = { ...languages[code], ...messages };
}

export type Translate = (
  key: keyof Messages,
  values?: Readonly<Record<string, string | number>>,
) => string;

/** `fr-CA` falls back to `fr`, then to English. */
export function translator(lang: string): Translate {
  const code = lang.toLowerCase();
  const own = { ...languages[code.split("-")[0] as string], ...languages[code] };
  return (key, values = {}) =>
    (own[key] ?? en[key] ?? key).replace(/\{(\w+)\}/g, (_, name: string) =>
      String(values[name] ?? ""),
    );
}
