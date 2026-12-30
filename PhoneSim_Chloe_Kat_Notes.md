# PhoneSim: Хлоя, Кэт и Крис — сопроводительная документация

## Сборка

- Контракт PhoneSim v1, приложение 0.1.0, коммит `d6d323729df5d47d12da88153e4982bbca4125f0` согласно предоставленной инструкции.
- Распаковать ZIP: каталог `chloe_kat_chris/` содержит `game.json`, остальные реестры и эпизоды. В движок передаётся именно этот каталог.
- Постоянный ID игры: `chloe_kat_chris`. Название «Хлоя, Кэт и Крис» рабочее, поскольку автор не указал отдельного официального названия.
- Источник: `Chloe_and_Kat_Chat.json`, последняя сохранённая версия 12; SHA-256 исходника: `758e48a9c0264dc6b0de7ebaf5d9b317379fd3814bc68704e98da67de59feef3`.
- Персонаж игрока — Кэт; Хлоя и Крис — NPC. Сначала доступен чат с Хлоей; чат с Крисом открывается перед его первым сообщением. Другие упомянутые персонажи не имеют прямых реплик и не добавлены как контакты.
- Сохранены 2704 исходные обычные реплики и 8 текстов вариантов 4 значимых выборов. Обычные ответы Кэт — одиночные `choice` (включая намеренно повторяющиеся или последовательные ответы); фотореплики Кэт оформлены как исходящие `message` с кнопкой отправки.
- 28 авторских сцен сохранены как 28 глав. 35 эпизодов включают технические части разветвлений и маршрутизаторы. Маршрут не может попасть в чужую альтернативную сцену.
- Полные даты не записываются в игровой JSON согласно контракту; старые и новые календарные даты пересчитаны в сюжетные минуты относительно начала (день 1, 21:03, 25.12.2026). Переход через Новый год учтён. Для схождения двух веток первого выбора часы синхронизируются командой `advance_time` к точному времени второго выбора.
- Оригинальные разделители сцен и названия финалов приведены ниже. В контракте нет отображаемых названий у глав и текста у `end_story`, поэтому они сохранены в этой таблице, а не превращены в новые пузырьки переписки.
- Маршруты 2.3 и 2.4 содержат весь существующий текст, но ещё не имеют авторских продолжений. В текущем пакете в конце этих двух эпизодов предусмотрена техническая остановка `end_story`; это не новые сюжетные концовки.
- Никаких новых сюжетных реплик, социальных сетей, персонажей, скрытых подсказок или выборов не добавлено.

## Карта маршрутов

| Маршрут | Реплик в одном прохождении (включая выбранные ответы) | Последняя точка | Статус |
|---|---:|---|---|
| 2.1 — остановить Хлою | 1089 | Конец • Всё остаётся на своих местах | Авторская концовка |
| 2.1 — продолжить | 1425 | Конец • Место для троих | Авторская концовка |
| 2.2 — такси | 1312 | Конец • Конец старой дружбы, начало новой | Авторская концовка |
| 2.2 — забрать Хлою | 1240 | Конец • Больше не подруги, но кто? | Авторская концовка |
| 2.3 — девушки идут вдвоём | 614 | Техническая остановка: авторская ветка пока не завершена | Продолжение не написано |
| 2.4 — Хлоя идёт одна | 642 | Техническая остановка: авторская ветка пока не завершена | Продолжение не написано |

## Соответствие авторских сцен главам

| № | Авторское название / разделитель | ID главы | Входной эпизод | Условие маршрута / окончание |
|---:|---|---|---|---|
| 1 | Пятница, 25 декабря • Ночь (название выведено из даты первой реплики) | `chapter_first_club_night` | `first_club_night` | Общий пролог |
| 2 | Суббота, 26 декабря • Утро | `chapter_morning_after_club` | `morning_after_club` | Общий пролог |
| 3 | Вторник, 29 декабря • Вечер | `chapter_chloe_new_boyfriend` | `chloe_new_boyfriend` | Общий пролог |
| 4 | Среда, 30 декабря • Утро | `chapter_chris_first_chat` | `chris_first_chat` | Общий пролог |
| 5 | Среда, 30 декабря • Вечер | `chapter_chloe_evening_revelation` | `chloe_evening_revelation` | Общий пролог |
| 6 | Пятница, 1 января • Вечер | `chapter_friday_invitation` | `friday_invitation` | Общая развилка |
| 7 | Пятница, 1 января • Ночь | `chapter_club_chloe_chris` | `club_chloe_chris` | invite_chris=true; join_club=false |
| 8 | Суббота, 2 января • Утро | `chapter_club_chloe_chris_morning` | `club_chloe_chris_morning` | invite_chris=true; join_club=false |
| 9 | Суббота, 9 января • День | `chapter_club_chloe_chris_gallery` | `club_chloe_chris_gallery` | invite_chris=true; join_club=false |
| 10 | Среда, 27 января • Вечер | `chapter_club_chloe_chris_anniversary` | `club_chloe_chris_anniversary` | invite_chris=true; join_club=false |
| 11 | Пятница, 29 января • Ночь | `chapter_club_chloe_chris_final_choice` | `club_chloe_chris_final_choice` | invite_chris=true; join_club=false |
| 12 | Суббота, 30 января • Утро | `chapter_club_chloe_chris_ending_friends` | `club_chloe_chris_ending_friends` | invite_chris=true; join_club=false; club_final_reaction="stop"; Конец • Всё остаётся на своих местах |
| 13 | Суббота, 30 января • Утро | `chapter_club_poly_confession` | `club_poly_confession` | invite_chris=true; join_club=false; club_final_reaction="continue" |
| 14 | Суббота, 30 января • Вечер | `chapter_club_poly_movie` | `club_poly_movie` | invite_chris=true; join_club=false; club_final_reaction="continue" |
| 15 | Пятница, 5 февраля • День | `chapter_club_poly_friday_invite` | `club_poly_friday_invite` | invite_chris=true; join_club=false; club_final_reaction="continue" |
| 16 | Суббота, 6 февраля • Вечер | `chapter_club_poly_ending` | `club_poly_ending` | invite_chris=true; join_club=false; club_final_reaction="continue"; Конец • Место для троих |
| 17 | Суббота, 2 января • Утро | `chapter_club_all_three` | `club_all_three` | invite_chris=true; join_club=true |
| 18 | Суббота, 2 января • Вечер | `chapter_club_three_discomfort` | `club_three_discomfort` | invite_chris=true; join_club=true |
| 19 | Вторник, 5 января • Вечер | `chapter_club_three_chloe_consult` | `club_three_chloe_consult` | invite_chris=true; join_club=true |
| 20 | Пятница, 8 января • Вечер | `chapter_club_three_breakup` | `club_three_breakup` | invite_chris=true; join_club=true |
| 21 | Суббота, 9 января • После полуночи | `chapter_club_three_pickup_choice` | `club_three_pickup_choice` | invite_chris=true; join_club=true |
| 22 | Суббота, 9 января • Утро | `chapter_club_three_taxi_comfort` | `club_three_taxi_comfort` | invite_chris=true; join_club=true; club_breakup_support="taxi" |
| 23 | Понедельник, 11 января • Вечер | `chapter_club_three_taxi_chloe_conflict` | `club_three_taxi_chloe_conflict` | invite_chris=true; join_club=true; club_breakup_support="taxi" |
| 24 | Вторник, 12 января • Вечер | `chapter_club_three_taxi_new_friend` | `club_three_taxi_new_friend` | invite_chris=true; join_club=true; club_breakup_support="taxi"; Конец • Конец старой дружбы, начало новой |
| 25 | Суббота, 9 января • Утро | `chapter_club_three_pickup_morning` | `club_three_pickup_morning` | invite_chris=true; join_club=true; club_breakup_support="pickup" |
| 26 | Суббота, 9 января • День | `chapter_club_three_pickup_love` | `club_three_pickup_love` | invite_chris=true; join_club=true; club_breakup_support="pickup"; Конец • Больше не подруги, но кто? |
| 27 | Пятница, 1 января • Ночь | `chapter_club_girls` | `club_girls` | invite_chris=false; join_club=true; Техническая остановка: авторская ветка пока не завершена |
| 28 | Суббота, 2 января • После полуночи | `chapter_club_chloe_ex` | `club_chloe_ex` | invite_chris=false; join_club=false; Техническая остановка: авторская ветка пока не завершена |

## Недостающие изображения и аватары

**В исходнике нет самих файлов.** Игровые данные полностью воспроизводят доступный художественный материал: все фото и скриншоты пока отображаются исходными текстовыми сообщениями. Реестр медиа и ссылки на несуществующие файлы намеренно не активированы, чтобы движок мог открыть пакет. Графический комплект незавершён; изображения не создавались.

Для аватаров используются штатные серые круги. После получения изображений скопировать их в следующие места внутри каталога и указать соответствующий `avatar_path` в объекте персонажа в `characters.json`.

| Персонаж | Исходное имя-заглушка | Путь внутри пакета |
|---|---|---|
| Кэт | kat.png | `portraits/kat.png` |
| Хлоя | chloe.png | `portraits/chloe.png` |
| Крис | chris.png | `portraits/chris.png` |

Для 63 сюжетных изображений ниже заранее назначены уникальные ID и точные пути. Каталоги под будущие файлы входят в ZIP. После получения файлов создать `media.json` (массив объектов `{id, kind: "image", path, nsfw}`), добавить в `game.json` поле `files.media: "media.json"` и проставить `media_id` в указанной команде. Все нужные команды уже имеют тип `message`, в том числе исходящие изображения Кэт. Поле `text` можно оставить полностью дословным, чтобы сохранить авторское описание. Галерея будет работать по стандартным правилам движка после подключения изображений. Предварительная отметка `nsfw` относится только к планируемому оформлению и должна быть подтверждена по реальному изображению.

| № | ID медиа | Точный путь | Эпизод / ID команды | nsfw | Дословное описание |
|---:|---|---|---|---|---|
| 1 | `photo_first_club_night_01` | `media/first_club_night/photo_01.png` | `first_club_night` / `c_007` | false | 📷 [Фотография: фиолетовое пятно и чья-то лысина] |
| 2 | `photo_first_club_night_02` | `media/first_club_night/photo_02.png` | `first_club_night` / `c_020` | false | 📷 [Фотография: мужское ухо и половина потолка] |
| 3 | `photo_first_club_night_03` | `media/first_club_night/photo_03.png` | `first_club_night` / `c_050` | false | 📷 [Фотография: мужчина в белой рубашке, вместо лица световое пятно] |
| 4 | `photo_first_club_night_04` | `media/first_club_night/photo_04.png` | `first_club_night` / `c_071` | false | 📷 [Фотография: смазанный пол, ботинок и зелёные лазеры] |
| 5 | `photo_first_club_night_05` | `media/first_club_night/photo_05.png` | `first_club_night` / `c_092` | false | 📷 [Фотография: очень крупный план картошки фри] |
| 6 | `photo_morning_after_club_01` | `media/morning_after_club/photo_01.png` | `morning_after_club` / `c_056` | false | 📷 [Фотография: Крис, снимок с его аватарки] |
| 7 | `photo_chloe_new_boyfriend_01` | `media/chloe_new_boyfriend/photo_01.png` | `chloe_new_boyfriend` / `c_011` | false | 📷 [Фотография: Хлоя целует Криса в щёку, тот улыбается в камеру] |
| 8 | `photo_chloe_new_boyfriend_02` | `media/chloe_new_boyfriend/photo_02.png` | `chloe_new_boyfriend` / `c_019` | false | 📷 [Фотография: Крис с отпечатком красной помады на щеке] |
| 9 | `photo_chloe_new_boyfriend_03` | `media/chloe_new_boyfriend/photo_03.png` | `chloe_new_boyfriend` / `c_044` | false | 📷 [Фотография: синий учебник английского языка на книжной полке] |
| 10 | `photo_friday_invitation_01` | `media/friday_invitation/photo_01.png` | `friday_invitation` / `c_003` | false | 📷 [Фотография: блестящий серебристый топ на вешалке] |
| 11 | `photo_club_chloe_chris_01` | `media/club_chloe_chris/photo_01.png` | `club_chloe_chris` / `c_002` | false | 📷 [Фотография: Хлоя и Крис на танцполе, щёки раскраснелись от танцев] |
| 12 | `photo_club_chloe_chris_02` | `media/club_chloe_chris/photo_02.png` | `club_chloe_chris` / `c_016` | false | 📷 [Фотография: Крис держит Хлою за талию, она притянула его к себе за ворот рубашки] |
| 13 | `photo_club_chloe_chris_03` | `media/club_chloe_chris/photo_03.png` | `club_chloe_chris` / `c_035` | false | 📷 [Фотография: Хлоя прижимается щекой к Крису, её губы возле его уха, он улыбается] |
| 14 | `photo_club_chloe_chris_04` | `media/club_chloe_chris/photo_04.png` | `club_chloe_chris` / `c_050` | false | 📷 [Фотография: Крис целует Хлою в висок, она обнимает его и смеётся] |
| 15 | `photo_club_chloe_chris_morning_01` | `media/club_chloe_chris_morning/photo_01.png` | `club_chloe_chris_morning` / `c_048` | false | 📷 [Фотография: сковородка с небольшим золотистым блинчиком] |
| 16 | `photo_club_chloe_chris_morning_02` | `media/club_chloe_chris_morning/photo_02.png` | `club_chloe_chris_morning` / `c_053` | false | 📷 [Фотография: неровный комок теста на тарелке] |
| 17 | `photo_club_chloe_chris_morning_03` | `media/club_chloe_chris_morning/photo_03.png` | `club_chloe_chris_morning` / `c_057` | false | 📷 [Фотография: стопка аккуратных блинчиков, рядом клубничное варенье] |
| 18 | `photo_club_chloe_chris_morning_04` | `media/club_chloe_chris_morning/photo_04.png` | `club_chloe_chris_morning` / `c_060` | false | 📷 [Фотография: Хлоя крепко спит, обняв подушку, волосы торчат во все стороны] |
| 19 | `photo_club_chloe_chris_gallery_01` | `media/club_chloe_chris_gallery/photo_01.png` | `club_chloe_chris_gallery` / `c_013` | false | 📷 [Фотография в зеркале: Хлоя в коротком блестящем платье и туфлях на высоких каблуках] |
| 20 | `photo_club_chloe_chris_gallery_02` | `media/club_chloe_chris_gallery/photo_02.png` | `club_chloe_chris_gallery` / `c_017` | false | 📷 [Фотография: Хлоя в строгом пиджаке, юбке и очках без диоптрий] |
| 21 | `photo_club_chloe_chris_gallery_03` | `media/club_chloe_chris_gallery/photo_03.png` | `club_chloe_chris_gallery` / `c_027` | false | 📷 [Фотография: Хлоя в светлом свитере, прямых джинсах и бежевом пальто] |
| 22 | `photo_club_chloe_chris_gallery_04` | `media/club_chloe_chris_gallery/photo_04.png` | `club_chloe_chris_gallery` / `c_035` | true | 📷 [Фотография в зеркале: Хлоя в чёрном кружевном комплекте белья] |
| 23 | `photo_club_chloe_chris_gallery_05` | `media/club_chloe_chris_gallery/photo_05.png` | `club_chloe_chris_gallery` / `c_044` | true | 📷 [Фотография: Хлоя в светло-розовом комплекте белья] |
| 24 | `photo_club_chloe_chris_anniversary_01` | `media/club_chloe_chris_anniversary/photo_01.png` | `club_chloe_chris_anniversary` / `c_010` | false | 📷 [Скриншот карточки товара на Ozon: изящные серебристые серьги с прозрачными камнями] |
| 25 | `photo_club_chloe_chris_anniversary_02` | `media/club_chloe_chris_anniversary/photo_02.png` | `club_chloe_chris_anniversary` / `c_022` | false | 📷 [Скриншот карточки товара на Ozon: плюшевая игрушка в форме бокала коктейля с зонтиком и улыбающимся лицом] |
| 26 | `photo_club_chloe_chris_anniversary_03` | `media/club_chloe_chris_anniversary/photo_03.png` | `club_chloe_chris_anniversary` / `c_028` | false | 📷 [Скриншот карточки товара на Ozon: тапочки в форме двух пушистых цыплят с огромными глазами] |
| 27 | `photo_club_chloe_chris_anniversary_04` | `media/club_chloe_chris_anniversary/photo_04.png` | `club_chloe_chris_anniversary` / `c_033` | false | 📷 [Скриншот карточки товара на Ozon: кружка с сердитым котом и надписью «Не трогать до кофе»] |
| 28 | `photo_club_chloe_chris_anniversary_05` | `media/club_chloe_chris_anniversary/photo_05.png` | `club_chloe_chris_anniversary` / `c_035` | false | Тебе больше подойдёт вот эта. 📷 [Скриншот карточки товара на Ozon: фартук с нарисованной короной, блинчиком и надписью «Король завтрака»] |
| 29 | `photo_club_chloe_chris_anniversary_06` | `media/club_chloe_chris_anniversary/photo_06.png` | `club_chloe_chris_anniversary` / `c_042` | false | 📷 [Скриншот карточки товара на Ozon: огромная подушка для сна с надписью «Я не ленивая, я в режиме энергосбережения»] |
| 30 | `photo_club_chloe_chris_final_choice_01` | `media/club_chloe_chris_final_choice/photo_01.png` | `club_chloe_chris_final_choice` / `c_007` | false | 📷 [Фотография: Крис сидит за столиком, в полумраке поблёскивает тонкая серебряная цепочка на шее] |
| 31 | `photo_club_chloe_chris_final_choice_02` | `media/club_chloe_chris_final_choice/photo_02.png` | `club_chloe_chris_final_choice` / `c_017` | false | 📷 [Фотография: пальцы Хлои зацепились за цепочку на шее Криса; он наклонился к ней с улыбкой] |
| 32 | `photo_club_chloe_chris_final_choice_03` | `media/club_chloe_chris_final_choice/photo_03.png` | `club_chloe_chris_final_choice` / `c_045` | false | 📷 [Фотография: переплетённые пальцы Хлои и Криса на его колене; за окном машины размытые огни города] |
| 33 | `photo_club_chloe_chris_final_choice_04` | `media/club_chloe_chris_final_choice/photo_04.png` | `club_chloe_chris_final_choice` / `c_062` | true | 📷 [Фотография: Крис сидит на краю кровати без рубашки, в джинсах; на шее всё та же серебряная цепочка] |
| 34 | `photo_club_chloe_chris_final_choice_05` | `media/club_chloe_chris_final_choice/photo_05.png` | `club_final_continue_dialogue` / `c_112` | true | 📷 [Фотография: Крис сидит на кровати, завернувшись в белое покрывало; видны плечи, ключицы и серебряная цепочка. Он смущённо улыбается] |
| 35 | `photo_club_chloe_chris_final_choice_06` | `media/club_chloe_chris_final_choice/photo_06.png` | `club_final_continue_dialogue` / `c_121` | false | 📷 [Фотография: Хлоя в домашней футболке обнимает Криса со спины и целует его в щёку] |
| 36 | `photo_club_poly_confession_01` | `media/club_poly_confession/photo_01.png` | `club_poly_confession` / `c_011` | true | 📷 [Фотография: Хлоя сладко спит, обхватив подушку; покрывало до груди, лямка майки съехала на плечо, прядь волос на носу] |
| 37 | `photo_club_poly_confession_02` | `media/club_poly_confession/photo_02.png` | `club_poly_confession` / `c_020` | false | 📷 [Фотография: Хлоя сидит на кровати и трёт глаза кулачками, её волосы растрепаны] |
| 38 | `photo_club_poly_confession_03` | `media/club_poly_confession/photo_03.png` | `club_poly_confession` / `c_026` | false | 📷 [Фотография: Хлоя улыбается с закрытыми глазами; Крис бережно придерживает её за подбородок, кончиком пальца касается её губ] |
| 39 | `photo_club_poly_movie_01` | `media/club_poly_movie/photo_01.png` | `club_poly_movie` / `c_008` | false | 📷 [Фотография: несколько пачек чипсов, попкорн и шоколадные конфеты на столе] |
| 40 | `photo_club_poly_movie_02` | `media/club_poly_movie/photo_02.png` | `club_poly_movie` / `c_019` | false | 📷 [Скриншот: постер мистического детективного сериала и список из восьми доступных серий] |
| 41 | `photo_club_poly_movie_03` | `media/club_poly_movie/photo_03.png` | `club_poly_movie` / `c_022` | false | 📷 [Фотография: опустевшая наполовину тарелка блинчиков с вареньем] |
| 42 | `photo_club_poly_movie_04` | `media/club_poly_movie/photo_04.png` | `club_poly_movie` / `c_059` | false | 📷 [Скриншот: афиша кинотеатра с фантастическим триллером и вечерними сеансами] |
| 43 | `photo_club_poly_movie_05` | `media/club_poly_movie/photo_05.png` | `club_poly_movie` / `c_089` | false | 📷 [Скриншот: три соседних места в центре ряда, бронирование киносеанса на 16:00] |
| 44 | `photo_club_poly_friday_invite_01` | `media/club_poly_friday_invite/photo_01.png` | `club_poly_friday_invite` / `c_043` | false | Тогда помоги. 📷 [Фотография в зеркале: Кэт в строгих серых брюках и белой рубашке] |
| 45 | `photo_club_poly_friday_invite_02` | `media/club_poly_friday_invite/photo_02.png` | `club_poly_friday_invite` / `c_049` | false | 📷 [Фотография: Кэт в тёмных джинсах, свободном свитере и аккуратных ботинках] |
| 46 | `photo_club_poly_friday_invite_03` | `media/club_poly_friday_invite/photo_03.png` | `club_poly_friday_invite` / `c_058` | false | 📷 [Фотография в зеркале: Кэт в чёрных джинсах и мягкой голубой блузке с открытым воротом] |
| 47 | `photo_club_poly_ending_01` | `media/club_poly_ending/photo_01.png` | `club_poly_ending` / `c_098` | false | 📷 [Фотография: Кэт стоит в центре между Хлоей и Крисом; оба целуют её в щёки с разных сторон, Кэт улыбается и краснеет] |
| 48 | `photo_club_all_three_01` | `media/club_all_three/photo_01.png` | `club_all_three` / `c_009` | false | 📷 [Фотография: Кэт в чёрной юбке и белой рубашке поправляет волосы, Хлоя обнимает её за плечи] |
| 49 | `photo_club_all_three_02` | `media/club_all_three/photo_02.png` | `club_all_three` / `c_015` | false | 📷 [Фотография: Кэт с бокалом коктейля на фоне фиолетовых огней, смеётся над чем-то за кадром] |
| 50 | `photo_club_all_three_03` | `media/club_all_three/photo_03.png` | `club_all_three` / `c_030` | false | 📷 [Фотография: Кэт и Крис танцуют рядом; Кэт улыбается, прикрывая лицо ладонью] |
| 51 | `photo_club_all_three_04` | `media/club_all_three/photo_04.png` | `club_all_three` / `c_041` | false | 📷 [Фотография: Крис держит Кэт за руку во время танца, обе её руки подняты, волосы растрепались] |
| 52 | `photo_club_all_three_05` | `media/club_all_three/photo_05.png` | `club_all_three` / `c_046` | false | 📷 [Фотография: все трое обнимаются; Хлоя между Кэт и Крисом, все смеются] |
| 53 | `photo_club_all_three_06` | `media/club_all_three/photo_06.png` | `club_all_three` / `c_054` | false | 📷 [Фотография: Кэт и Крис сидят рядом на диванчике, она положила голову ему на плечо, он смотрит в камеру с улыбкой] |
| 54 | `photo_club_three_discomfort_01` | `media/club_three_discomfort/photo_01.png` | `club_three_discomfort` / `c_078` | false | 📷 [Фотография: раскрытая книга и блокнот с коротким списком подозреваемых] |
| 55 | `photo_club_three_pickup_choice_01` | `media/club_three_pickup_choice/photo_01.png` | `club_three_pickup_choice` / `c_010` | false | 📷 [Фотография: светящийся стакан на столике, изображение сильно смазано] |
| 56 | `photo_club_three_taxi_new_friend_01` | `media/club_three_taxi_new_friend/photo_01.png` | `club_three_taxi_new_friend` / `c_058` | false | 📷 [Фотография: раскрытая книга «Город без часов», закладка примерно на середине, рядом кружка чая] |
| 57 | `photo_club_three_taxi_new_friend_02` | `media/club_three_taxi_new_friend/photo_02.png` | `club_three_taxi_new_friend` / `c_069` | false | 📷 [Фотография: блокнот с нарисованной от руки схемой перекрёстков и несколькими вопросительными знаками] |
| 58 | `photo_club_three_pickup_morning_01` | `media/club_three_pickup_morning/photo_01.png` | `club_three_pickup_morning` / `c_031` | true | Вроде нормально. Она сама попросила показать тебе, что с ней всё в порядке. 📷 [Фотография: Хлоя развалилась на кровати Кэт в домашней футболке, на её шее видны несколько заметных засосов] |
| 59 | `photo_club_three_pickup_love_01` | `media/club_three_pickup_love/photo_01.png` | `club_three_pickup_love` / `c_009` | true | 📷 [Фотография в зеркале: Хлоя с широко раскрытыми глазами показывает несколько заметных красноватых засосов на шее] |
| 60 | `photo_club_three_pickup_love_02` | `media/club_three_pickup_love/photo_02.png` | `club_three_pickup_love` / `c_078` | false | 📷 [Фотография в зеркале: Хлоя в свитере с высоким горлом, натянутым почти до подбородка, с пунцовыми щеками] |
| 61 | `photo_club_girls_01` | `media/club_girls/photo_01.png` | `club_girls` / `c_013` | false | Да. Вот она. 📷 [Фотография: Хлоя танцует с поднятыми руками, её серебристый топ переливается в свете прожекторов] |
| 62 | `photo_club_chloe_ex_01` | `media/club_chloe_ex/photo_01.png` | `club_chloe_ex` / `c_010` | false | 📷 [Фотография: смазанный снимок мужчины в тёмной футболке возле барной стойки] |
| 63 | `photo_club_chloe_ex_02` | `media/club_chloe_ex/photo_02.png` | `club_chloe_ex` / `c_034` | false | 📷 [Фотография: Хлоя и Райан сидят рядом у барной стойки, он положил руку на спинку её стула] |

### Голосовое сообщение
В источнике есть одно голосовое сообщение: 🎤 [Голосовое сообщение, 0:27]. Оставлено дословным текстом в `first_club_night` / `c_032`. Аудиофайлы не поддерживаются контрактом PhoneSim v1, поэтому ссылка на аудио не добавлена.

## Проверки

- Все JSON прочитаны обратно из собранного каталога: UTF-8, без BOM; проверены допустимые ключи, уникальность ID, типы, пути, ссылки, участники чатов и направление переходов.
- Программный обход всех маршрутов сопоставил каждый доставляемый текст, отправителя, чат и сюжетное время с независимым обходом исходного JSON. Совпадение полное для всех 6 маршрутов.
- Все 2712 уникальных текстовых сообщений и вариантов достижимы хотя бы на одном маршруте; все 35 эпизодов достижимы. Четыре авторские концовки и две технические остановки изолированы.
- Фактический запуск в приложении PhoneSim не выполнялся: проверка выполнена по приложенной спецификации и симулятору команд. Финальную проверку на компьютере владельца можно выполнить его Codex.
