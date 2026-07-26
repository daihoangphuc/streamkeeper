import { QueryClient } from "@tanstack/react-query"

/*
 * Tuned cho VPS 1 CPU / 1 GB RAM.
 *
 * refetchOnWindowFocus mặc định làm MỌI query đang mount refetch cùng lúc
 * mỗi lần người dùng quay lại tab -> một burst hàng chục request đạp vào 1 core.
 * Dự án này đã có SSE (/api/v1/events/stream) đẩy thay đổi realtime về client,
 * nên dữ liệu vẫn tươi mà không cần đợt refetch đó.
 *
 * staleTime 30s + gcTime 5 phút: giữ cache lâu hơn khi điều hướng qua lại giữa
 * các trang (Overview <-> Recordings <-> Targets) => ít query lặp lại, UI mượt hơn.
 * refetchOnReconnect vẫn bật để sau khi mạng rớt thì đồng bộ lại.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
    },
  },
})
