# G5 评测报告

数据源：`combined-g5.jsonl`

| 方法 | 样本 | 命中 | 准确率 | 平均成本 | 平均耗时 |
|---|---|---|---|---|---|
| agent | 10 | 7 | 70.0% | $0.0069 | 79s |
| no-code | 10 | 10 | 100.0% | $0.0067 | 80s |
| sop | 10 | 3 | 30.0% | $0.0020 | 60s |

| 案例 | 方法 | 期望 | 实际 | 命中 |
|---|---|---|---|---|
| T01 | agent | diagnosed/dependency_unavailable | diagnosed/other | ❌ |
| T01 | agent | diagnosed/dependency_unavailable | diagnosed/dependency_unavailable | ✅ |
| T01 | no-code | diagnosed/dependency_unavailable | diagnosed/dependency_unavailable | ✅ |
| T01 | no-code | diagnosed/dependency_unavailable | diagnosed/dependency_unavailable | ✅ |
| T01 | sop | diagnosed/dependency_unavailable | inconclusive | ❌ |
| T01 | sop | diagnosed/dependency_unavailable | inconclusive | ❌ |
| T03 | agent | diagnosed/other | diagnosed/other | ✅ |
| T03 | agent | diagnosed/other | diagnosed/other | ✅ |
| T03 | no-code | diagnosed/other | diagnosed/other | ✅ |
| T03 | no-code | diagnosed/other | diagnosed/other | ✅ |
| T03 | sop | diagnosed/other | inconclusive | ❌ |
| T03 | sop | diagnosed/other | inconclusive | ❌ |
| T05 | agent | diagnosed/database_lock | diagnosed/database_lock | ✅ |
| T05 | agent | diagnosed/database_lock | diagnosed/database_lock | ✅ |
| T05 | no-code | diagnosed/database_lock | diagnosed/database_lock | ✅ |
| T05 | no-code | diagnosed/database_lock | diagnosed/database_lock | ✅ |
| T05 | sop | diagnosed/database_lock | no_anomaly | ❌ |
| T05 | sop | diagnosed/database_lock | diagnosed/dependency_latency | ❌ |
| T07 | agent | no_anomaly | inconclusive | ❌ |
| T07 | agent | no_anomaly | inconclusive | ❌ |
| T07 | no-code | no_anomaly | no_anomaly | ✅ |
| T07 | no-code | no_anomaly | no_anomaly | ✅ |
| T07 | sop | no_anomaly | no_anomaly | ✅ |
| T07 | sop | no_anomaly | no_anomaly | ✅ |
| T10 | agent | inconclusive | inconclusive | ✅ |
| T10 | agent | inconclusive | inconclusive | ✅ |
| T10 | no-code | inconclusive | inconclusive | ✅ |
| T10 | no-code | inconclusive | inconclusive | ✅ |
| T10 | sop | inconclusive | diagnosed/schema_code_mismatch | ❌ |
| T10 | sop | inconclusive | inconclusive | ✅ |
