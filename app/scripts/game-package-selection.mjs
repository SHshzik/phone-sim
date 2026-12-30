export function isGamePackageFolder(name) {
  return typeof name === "string" && /^[a-z][a-z0-9_-]*$(?![\s\S])/.test(name);
}

export function selectGamePackageFolder(name = "game") {
  if (!isGamePackageFolder(name)) {
    throw new Error("PHONESIM_PACKAGE должен содержать имя каталога пакета в app/.");
  }
  return name;
}
