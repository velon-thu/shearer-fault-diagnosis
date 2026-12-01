/**
 * 登记一台平板：库里只存密钥的哈希。重复登记同一台 = 换密钥。
 *   echo "<agentKey>" | pnpm nfc:register TAB-01
 */
import { readFileSync } from "node:fs";
import { initializeSqlite } from "../db/sqlite";
import { NfcStore } from "./store";

const tabletId = process.argv[2];
const key = readFileSync(0, "utf8").trim();

if (!tabletId || key.length < 16) {
  console.error("用法：echo <agentKey> | pnpm nfc:register <平板编号>（密钥至少 16 位）");
  process.exit(2);
}

new NfcStore(initializeSqlite()).registerTablet(tabletId, key);
console.log(`已登记 ${tabletId}`);
