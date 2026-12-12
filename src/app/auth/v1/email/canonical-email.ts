export function canonicalV1Email(email: string) {
  const [name, domain] = email.split("@");
  const local = name.split("+")[0] || name;
  if (["gmail.com", "googlemail.com"].includes(domain)) return local.replaceAll(".", "") + "@gmail.com";
  if (["ya.ru", "yandex.ru", "yandex.com", "yandex.by", "yandex.kz", "yandex.ua"].includes(domain)) {
    return local.replaceAll("-", ".") + "@yandex.ru";
  }
  if (["me.com", "mac.com", "icloud.com"].includes(domain)) return local + "@icloud.com";
  return local + "@" + domain;
}
