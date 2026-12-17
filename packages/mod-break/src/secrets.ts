const SECRET_NAMES = [
  /^\.env/i, /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials|dockercfg)$/i, /^nuget(\..*)?\.config$/i,
  /(^|[._-])(credentials?|secrets?|service[._-]?account)(([._-].*)?\.(json|ya?ml|toml|ini|txt|cfg|conf|csv|xml|properties)|([_-][^.]*)?)$/i,
];
const SECRET_FOLDER = /(^|\/)\.(ssh|aws|gnupg|azure|kube)\//i;

export function isLikelySecret(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return SECRET_FOLDER.test(path) || SECRET_NAMES.some((pattern) => pattern.test(name));
}
