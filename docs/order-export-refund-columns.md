# 訂單總表匯出：退款金額與實收金額

## 問題

銷售管理匯出的「總表」（`POST /orders/export`）只有訂單狀態（例如 `PARTIAL_REFUND`），
看不出退了多少；「訂單總額」也沒扣掉退款，財務無法直接對帳。

## 設計

在總表最後（「商品備註」之後）新增兩欄，不改動既有欄位順序與內容：

| 欄位 | 內容 | 計算 |
|------|------|------|
| 退款金額 | 該訂單已退款總額 | `payment_log.status = 'REFUND'` 的 `price` 加總；無退款為 0 |
| 實收金額 | 訂單扣除退款後的金額 | 訂單總額 − 退款金額 |

- 資料來源是既有的 `payment_log`（`exportOrderLogsFromDatabase` 的 select 補上 `status`、`price`），不新增查詢。
- 只影響 `orderLog` 總表；`orderProduct`、`orderDiscount` 匯出不變。
- 計算集中在 `order.export.helper.ts` 的 `sumRefundAmount`，`orderLogToRawCsv` 只負責取用。

## 邊界

- `price` 為 null 視為 0；`status` 為 null 的付款紀錄不算退款。
- 實收金額不低於 0 以外不另做處理（與「訂單總額」同樣不為負）。
