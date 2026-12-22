-- 为活动记录增加当时环境气象字段（气温、相对湿度、露点、体感温度、风速、天气码与来源）
-- 每次新同步的室外活动按起止时间与 GPS 坐标实时反查并缓存，历史活动只需回填一次。
ALTER TABLE `activities` ADD `temp_c` real;
--> statement-breakpoint
ALTER TABLE `activities` ADD `humidity_pct` integer;
--> statement-breakpoint
ALTER TABLE `activities` ADD `dew_point_c` real;
--> statement-breakpoint
ALTER TABLE `activities` ADD `apparent_temp_c` real;
--> statement-breakpoint
ALTER TABLE `activities` ADD `wind_speed_kmh` real;
--> statement-breakpoint
ALTER TABLE `activities` ADD `weather_code` integer;
--> statement-breakpoint
ALTER TABLE `activities` ADD `weather_source` text;
--> statement-breakpoint
ALTER TABLE `activities` ADD `weather_fetched_at` integer;
