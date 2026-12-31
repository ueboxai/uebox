#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

/**
 * 认编辑器界面上的控件、替用户点和打字，外加读用户自己的撤销栈。给 Sky（桌面语音助手）用。
 *
 * at / find / track / edits 只读：最多展开折叠的分组、切标签页、滚动，绝不改任何属性值，也不产生事务。
 * press / type / drag 等于用户自己动手：会改东西，进用户的撤销栈，不进 agent 的。
 *
 * 坐标一律是**屏幕物理像素**（多显示器虚拟桌面），和盒子端 src/shared/sky.ts 一致。
 * 匹配用的是界面上**显示出来的文字**，编辑器是中文就认中文，是英文就认英文。
 *
 * 一个目标长这样：
 *   { id, name, role, value?, path, rect:{x,y,width,height}, windowId, window, enabled?, direction? }
 * path 从外到内。菜单项接在打开它的东西后面：「窗口 > 世界场景设置」「视口 1 > 光照 > 无光照」，右键菜单接在被点的那个后面。
 * role: property / category / row / button / checkbox / combo / input / menu / tab /
 *       node / pin / column / viewport / panel / text
 */
class FUAL_UiCommands
{
public:
	static void RegisterCommands(TMap<FString, TFunction<void(const TSharedPtr<FJsonObject>&, const FString)>>& CommandMap);

	/**
	 * ui.at —— 这个点上是什么。
	 *
	 * 请求: { x, y }
	 * 响应: { ok, found, target? }
	 *
	 * 属性行上点到标签、勾选框、输入框都算这一整行；行里有名字的按钮（例如「重置为默认值」）单独算。
	 */
	static void Handle_At(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/**
	 * ui.find —— 按显示的名字找控件。
	 *
	 * 请求: { name, role?, within?, windowId?, reveal?, limit? }
	 *   within  限定在哪儿：标签页、窗口标题、分组名，可以用「细节 > 碰撞」这样的路径
	 *   reveal  允许展开分组、切标签页、滚动到它。没找到时一切恢复原样
	 * 响应: { ok, targets:[...], others:[路径...], near?:[路径...], revealed, covered, partial, elapsedMs }
	 *   near    只在一个都没找到时给：范围内名字最像的几个，最像的在前。界面叫「游戏模式重载」，
	 *           用户说「游戏模式重写」时，从这里挑对的再找一次
	 *   others  还有这些同名的，但要另外滚动或展开才看得到。带上 within 再找一次就能定位
	 *   covered 找到了但被别的窗口、或同窗口里拉开的抽屉盖住的个数，不会放进 targets
	 *   partial 时间到了，没把所有列表翻完
	 *
	 * 精确同名优先；一个精确的都没有才返回「名字里包含」的。
	 */
	static void Handle_Find(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/**
	 * ui.track —— 之前那个控件现在在哪。
	 *
	 * 请求: { id }
	 * 响应: { ok, found, visible, target?, reason? }
	 *   reason: unknown_id（没发过这个编号）/ gone（控件没了）/ hidden（还在，但滚出去了或被盖住）
	 */
	static void Handle_Track(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/**
	 * ui.edits —— 用户自己做过、还能撤销的改动。agent 的改动在另一条栈上，不会出现在这里。
	 *
	 * 请求: { limit? }   默认 200，取最近的
	 * 响应: { ok, total, entries:[{ id, title, context, objects:[{name,class}], properties:[...] }] }
	 *   从旧到新。id 是事务自己的 GUID，撤销再重做也不变。
	 *   properties 形如「RelativeLocation = (X=100.0,Y=0.0,Z=0.0)」，等号右边是**现在**的值，
	 *   同一个属性后来又改过的话，早先那条显示的也是最新值。
	 */
	static void Handle_Edits(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/**
	 * ui.press —— 点一下。真实鼠标不动，编辑器不用在前台。
	 *
	 * 请求: { id 或 x,y, button?: "left"|"right", count?: 1|2, modifiers?: ["ctrl","shift","alt"], part?: "expander" }
	 *   属性行左键点的是它的值（勾选框、下拉框…），右键点的是名字
	 *   part    "expander" 点行首的展开箭头
	 * 响应: { ok, handled, target?, gone?, opened? }
	 *   target  点完重新读的，含 value；gone 表示控件随之消失（菜单项点完菜单就关了）
	 *   opened  新出现的窗口、菜单或面板的名字
	 *   弹出对话框时回 { ok: false, handled: false, modal: 标题 }，此时 ui.* 照常可用，其余命令返回 409
	 *   编辑器十秒没缓过来回 { ok: false, handled: false, busy: true }
	 * 没点成: { ok: false, error }，error: unknown_id / gone / hidden / disabled / no_expander / outside（坐标不在编辑器窗口上）
	 */
	static void Handle_Press(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/**
	 * ui.type —— 往输入框、数值框、搜索框里打字。
	 *
	 * 请求: { id, text, replace?: true, commit?: "enter"|"none" }
	 *   一行几个数的属性（位置、旋转、缩放），每个数单独有编号：名字是 X / Y / Z，也可以直接找「位置Z」
	 * 响应: { ok, handled, value, target?, gone? }   value 是打完重新读的
	 * 没打成: { ok: false, error }，error 比 ui.press 多 not_editable / read_only / interrupted（等弹出列表填满时用户点了别处，字留着没提交）
	 */
	static void Handle_Type(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/**
	 * ui.drag —— 按住左键从一处拖到另一处。真实鼠标不动，编辑器不用在前台。
	 *
	 * 请求: { from: { id } 或 { x, y }, to: 同左, modifiers?: ["ctrl","shift","alt"] }
	 * 响应: { ok, handled, dropped, created?: [Actor 名...], changed?, opened? }
	 *   dropped 目标收下了。拖进视口、在视口里拖时，还要真的多了 Actor 或者进了用户的撤销栈才算
	 *   changed 用户撤销栈上新的一步叫什么
	 *   opened  松开后弹出来的菜单或窗口（例如内容浏览器里拖到文件夹上问「移动还是复制」）
	 *   弹出对话框、卡住时和 ui.press 一样回 modal / busy
	 * 没拖成: { ok: false, error, side?: "from"|"to" }，error 比 ui.press 多
	 *   not_draggable（按住它拖没反应）/ too_close（两点太近）/ in_use（用户正拖着东西）/ interrupted（拖到一半被打断，已取消）
	 */
	static void Handle_Drag(const TSharedPtr<FJsonObject>& Payload, const FString RequestId);

	/** ui.press 弹出的对话框开着时，把这件事排进对话框自己的循环里执行。没有这样的对话框就回 false，什么也不做 */
	static bool RunInDialog(TFunction<void()> Work);

	/** 对话框开着时拒绝非 UI 请求，避免过期操作延迟执行。 */
	static bool BlockedByDialog(const FString& Method);

	/**
	 * 接下来几秒别给编辑器降速。
	 *
	 * 编辑器不在前台时引擎把它压到每秒 3 帧，而一次 ui.find 要等好几帧画面，
	 * 用户在盒子里说话时编辑器偏偏总在后台。每收到一条命令就续一次，停了就恢复降速；
	 * 用户的「在后台时占用较少 CPU」设置不动。
	 */
	static void KeepAwake();

	/** 模块卸载时摘掉委托 */
	static void Shutdown();
};
