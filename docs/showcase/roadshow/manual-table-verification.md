# 手动验真：改交付表的一格

使用仓库内的合成样例。从 DataClinic 仓库根目录运行，需已安装项目依赖和 DuckDB 命令行客户端。`duckdb --version` 可检查客户端是否可用。

## 1. 编译并验原件

```sh
demo_dir="$(mktemp -d)"
npm run gate -- examples/sample-data/clinic_minimal_demo.csv --mode offline --out "$demo_dir/gate"
original="$demo_dir/gate/verified_gate.duckdb"
receipt="$demo_dir/gate/gate_receipt.json"
npm run verify -- "$original" --receipt "$receipt"
```

原件应返回 `"ok": true`。在 DataClinic Next 完成编译后，也可以使用该次运行目录中的 `verified_gate.duckdb` 和 `gate_receipt.json`。

## 2. 打开数据库副本，修改一个值

```sh
copy="$demo_dir/gate-demo.duckdb"
cp "$original" "$copy"
duckdb "$copy"
```

逐条执行，观察第一行「泊位数」从 120 变为 999999：

```sql
SELECT "泊位数" FROM raw_immutable_snapshot WHERE _row_id = 1;
UPDATE raw_immutable_snapshot SET "泊位数" = '999999' WHERE _row_id = 1;
SELECT "泊位数" FROM raw_immutable_snapshot WHERE _row_id = 1;
```

输入 `.quit` 退出 DuckDB，释放副本的文件锁。

## 3. 用原凭单验副本

```sh
npm run verify -- "$copy" --receipt "$receipt"
```

应返回 `CHAIN_BROKEN`，提示实时表内容哈希与审计记录不符。这里验证的是交付后单点改动可被发现。离线审计回放是另一份交付件，可从 Next 的「闸门交付」下载，在浏览器里单独验真。
