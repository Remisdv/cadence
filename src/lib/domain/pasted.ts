/**
 * Images collées (presse-papiers) ou glissées dans un champ qui part à l'IA : extraites du
 * `DataTransfer`, puis lues en base64 pour `attachment_save`, qui les écrit sur le disque. Le chat
 * les joint ensuite comme des fichiers (copiés dans le dossier de la conversation).
 */

/** Types d'image acceptés (ceux que `attachment_save` sait nommer). */
export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/svg+xml",
];

/** Taille maximale d'une image collée (comme côté Rust). */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/** Images d'un collage ou d'un dépôt ; vide s'il n'y a que du texte. */
export function imageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  // Certains navigateurs ne remplissent que `items` au collage d'une capture.
  const fromItems = Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
  const all = files.length > 0 ? files : fromItems;
  return all.filter((file) => IMAGE_TYPES.includes(file.type));
}

/** Contenu d'un fichier en base64 (sans préfixe `data:`). */
export async function toBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  // Par tranches : `String.fromCharCode(...bytes)` déborde la pile sur une grosse image.
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Mention d'une image jointe dans un texte (réponse à une question de l'IA). */
export const imageMention = (path: string) => `[image jointe : ${path}]`;

/** Nom affiché d'un chemin de fichier. */
export const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** Message d'erreur d'une image trop lourde, ou `null`. */
export function imageTooBig(file: Blob): string | null {
  return file.size > IMAGE_MAX_BYTES ? "L'image dépasse 20 Mo." : null;
}
