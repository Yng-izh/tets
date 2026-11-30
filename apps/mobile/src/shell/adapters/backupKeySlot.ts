/**
 * 备份密钥槽的**只读**状态探测（数据保护页「加密归档」那一行的真实来源）。
 *
 * 为什么必须单独一个探测：该行此前在路由里写死成 `encryption: 'unknown'`（「未知（读不到密钥槽状态）」），
 * 于是无论槽里有没有密钥、读得出读不出，界面都只有一句笼统的「未知」—— 那不是状态，那是「我没查」。
 * 三种结论必须分开，因为后续动作完全不同：
 *   · `established`：槽里有一条合法记录 ⇒ 加密备份可做（显示 keyVersion / 记录格式）；
 *   · `absent`：存储**真的是空的**（key-store 的 `missing`）⇒ 尚未建立，是明确状态，不是「未知」；
 *   · `unreadable`：读失败 / 记录损坏 / 版本不认识 ⇒ 这才叫不知道，**必须给出具体原因**
 *     （哪个端口、哪一步、什么错误），不许只说「未知」。
 *     **此时绝不重建**（重建会让已写出去的备份永久打不开），只如实报原因。
 *
 * 本探测**只读**：不写任何键、不迁移、不生成密钥。首次生成发生在启动装配
 * （`productionAssembly.resolveBackupKeyRefAtBoot` → `provisionFirstRun`），这里只回答「现在槽是什么状态」。
 *
 * 读口与启动装配**同一套**（`createMigratingSecureStoreKeyPorts`：读 v2、v2 缺失回退 v1），
 * 否则会出现「启动读得到、这里读不到」的两套口径 —— 那正是排查时最费时间的一种假象。
 */
import { createBackupKeyStore } from '@jingluo/infrastructure/backup/key-store'
import {
  BACKUP_KEY_STORE_KEY,
  BACKUP_KEY_STORE_KEY_V1,
  createMigratingSecureStoreKeyPorts,
} from '@jingluo/infrastructure/crypto/native'

export type BackupKeySlotState = 'established' | 'absent' | 'unreadable'

export type BackupKeySlotReading = {
  readonly state: BackupKeySlotState
  /**
   * 一句话原因：**具体到端口 / 步骤 / 错误**（不含口令、不含盐）。
   * 界面把它原样显示在小字里，日志里也 grep 得到同一句。
   */
  readonly detail: string
  /** 已建立时的密钥代号（其它态为 null）。 */
  readonly keyVersion: number | null
  /** 读的是哪个键（诊断用）。 */
  readonly keyName: string
}

/** 只用到 `get` 的最小形状（`SecureKvPort` / `SecureStorePort` 都满足它）。 */
export type BackupKeySlotStore = {
  get(key: string): Promise<string | null>
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const READ_ONLY_WRITE = '密钥槽探测只读：拒绝写任何键'
const READ_ONLY_DELETE = '密钥槽探测只读：拒绝删任何键'

/**
 * 读一次密钥槽。**从不抛**：任何异常都落成 `unreadable` 并带上「哪一步抛的」。
 *
 * `store` 为 null/undefined = 装配没给出 SecureStore 端口（container 为 null 的那条路），
 * 这时结论同样是 `unreadable`，但原因写的是「端口没接上」，而不是含糊的「读不到」。
 */
export const probeBackupKeySlot = async (
  store: BackupKeySlotStore | null | undefined,
  now: () => number = () => Date.now(),
): Promise<BackupKeySlotReading> => {
  if (store === null || store === undefined) {
    return {
      state: 'unreadable',
      detail: `SecureStore 端口没有接上（container / ports.secureStore 为 null）：读不到密钥槽 ${BACKUP_KEY_STORE_KEY}`,
      keyVersion: null,
      keyName: BACKUP_KEY_STORE_KEY,
    }
  }

  // 读到过哪些键、各自什么结果：出错时把这条轨迹拼进 detail —— 「哪一步」不能靠猜。
  const trace: string[] = []

  try {
    const ports = createMigratingSecureStoreKeyPorts({
      store: {
        getItemAsync: async (name: string) => {
          try {
            const value = await store.get(name)
            trace.push(value === null || value === '' ? `${name}=空` : `${name}=${String(value.length)}B`)
            return value
          } catch (error) {
            trace.push(`${name} 读失败：${describeError(error)}`)
            throw error
          }
        },
        setItemAsync: async () => {
          throw new Error(READ_ONLY_WRITE)
        },
        deleteItemAsync: async () => {
          throw new Error(READ_ONLY_DELETE)
        },
      },
      now,
      // 校验器复用读侧同一套口径（与启动装配逐字一致）。探测路径本身不调 migrate()，
      // 这里给实现只是为了满足端口契约，绝不在这里搬运任何键。
      validate: async (record: string) => {
        const probe = createBackupKeyStore({
          read: async () => record,
          write: async () => {
            throw new Error(READ_ONLY_WRITE)
          },
          now,
        })
        const loaded = await probe.load()
        return loaded.ok
          ? { ok: true, detail: '' }
          : { ok: false, detail: `${loaded.issue.code}: ${loaded.issue.detail}` }
      },
    })

    const keyStore = createBackupKeyStore({
      read: ports.read,
      write: async () => {
        throw new Error(READ_ONLY_WRITE)
      },
      now,
    })
    const loaded = await keyStore.load()

    if (loaded.ok) {
      return {
        state: 'established',
        detail:
          `密钥槽 ${BACKUP_KEY_STORE_KEY} 读出合法记录：keyVersion=${String(loaded.record.keyVersion)}` +
          ` / kdfVersion=${String(loaded.record.kdfVersion)} / 记录格式 v${String(loaded.record.version)}` +
          `（读口：v2 → v1 回退；${trace.join('，') || '未触发回退'}）`,
        keyVersion: loaded.record.keyVersion,
        keyName: BACKUP_KEY_STORE_KEY,
      }
    }

    if (loaded.issue.code === 'missing') {
      return {
        state: 'absent',
        detail:
          `密钥槽是空的：${BACKUP_KEY_STORE_KEY} 与旧键 ${BACKUP_KEY_STORE_KEY_V1} 都没有记录` +
          `（SecureStore.get 都返回空，${trace.join('，') || '无读取记录'}）—— ` +
          '本机尚未建立备份密钥，重启应用时启动装配会自动建立',
        keyVersion: null,
        keyName: BACKUP_KEY_STORE_KEY,
      }
    }

    return {
      state: 'unreadable',
      detail:
        `读密钥槽失败（${loaded.issue.code}）：${loaded.issue.detail}；` +
        `读取轨迹：${trace.join('，') || '无'}；处置：${loaded.issue.remedy}`,
      keyVersion: null,
      keyName: BACKUP_KEY_STORE_KEY,
    }
  } catch (error) {
    return {
      state: 'unreadable',
      detail: `读密钥槽抛错（端口 SecureStore.get，读取轨迹：${trace.join('，') || '无'}）：${describeError(error)}`,
      keyVersion: null,
      keyName: BACKUP_KEY_STORE_KEY,
    }
  }
}
